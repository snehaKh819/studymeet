
import * as Y from 'yjs';
import prisma from '../lib/prisma.js';
import { isMember } from '../lib/roomAccess.js';
import { isUuid } from '../lib/config.js';

const MAX_UPDATE_BYTES = 256 * 1024;
const MAX_NOTES_LENGTH = 200_000;
const MAX_UPDATES_PER_SECOND = 300;

const channel = (roomId) => `notes:${roomId}`;

const toU8 = (value) => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
};

export function attachNotes(io) {
  const sessions = new Map();
  const loading = new Map();

  const saveInterval = () =>
    Number(process.env.NOTES_SAVE_INTERVAL_MS || 2000);

  const unloadGrace = () =>
    Number(process.env.NOTES_UNLOAD_GRACE_MS || 30_000);

  async function getSession(roomId) {
    const existing = sessions.get(roomId);

    if (existing) {
      clearTimeout(existing.unloadTimer);
      existing.unloadTimer = null;
      return existing;
    }

    if (loading.has(roomId)) return loading.get(roomId);

    const promise = (async () => {
      const row = await prisma.roomNotes.upsert({
        where: { roomId },
        create: { roomId },
        update: {},
      });

      const doc = new Y.Doc();
      const text = doc.getText('content');

      const session = {
        roomId,
        doc,
        text,
        sockets: new Map(),
        saveTimer: null,
        unloadTimer: null,
        savePromise: Promise.resolve(),
        dead: false,
      };

      if (row.yjsState) {
        Y.applyUpdate(doc, row.yjsState, 'load');
      } else if (row.content) {
        doc.transact(() => {
          text.insert(0, row.content);
        }, 'seed');

        await flush(session);
      }

      doc.on('update', (update, origin) => {
        if (origin === 'load' || origin === 'seed') return;

        const target = io.to(channel(roomId));

        if (typeof origin === 'string' && session.sockets.has(origin)) {
          target.except(origin).emit('notes:update', {
            roomId,
            update,
          });
        } else {
          target.emit('notes:update', { roomId, update });
        }

        scheduleSave(session);
      });

      sessions.set(roomId, session);
      return session;
    })().finally(() => loading.delete(roomId));

    loading.set(roomId, promise);
    return promise;
  }

  function scheduleSave(session) {
    if (session.saveTimer || session.dead) return;

    session.saveTimer = setTimeout(() => {
      session.saveTimer = null;
      save(session);
    }, saveInterval());

    session.saveTimer.unref?.();
  }

  function save(session) {
    session.savePromise = session.savePromise.then(async () => {
      if (session.dead) return;

      try {
        await prisma.roomNotes.update({
          where: { roomId: session.roomId },
          data: {
            content: session.text.toString(),
            yjsState: Buffer.from(
              Y.encodeStateAsUpdate(session.doc)
            ),
          },
        });
      } catch (err) {
        console.error('Notes save failed:', err.message);
        scheduleSave(session);
      }
    });

    return session.savePromise;
  }

  async function flush(session) {
    clearTimeout(session.saveTimer);
    session.saveTimer = null;
    await save(session);
  }

  function destroySession(session) {
    session.dead = true;

    clearTimeout(session.saveTimer);
    clearTimeout(session.unloadTimer);

    session.doc.destroy();
    sessions.delete(session.roomId);
  }

  function scheduleUnload(session) {
    if (session.unloadTimer || session.sockets.size > 0) return;

    session.unloadTimer = setTimeout(async () => {
      if (session.sockets.size > 0) return;

      await flush(session);
      destroySession(session);
    }, unloadGrace());

    session.unloadTimer.unref?.();
  }

  async function leave(socket, session) {
    if (!session.sockets.delete(socket.id)) return;

    socket.leave(channel(session.roomId));
    socket.data.notesJoined.delete(session.roomId);

    scheduleUnload(session);
  }

  function rateLimited(socket) {
    const now = Math.floor(Date.now() / 1000);
    const bucket = socket.data.notesBucket;

    if (bucket.second !== now) {
      bucket.second = now;
      bucket.count = 0;
    }

    return ++bucket.count > MAX_UPDATES_PER_SECOND;
  }

  io.on('connection', (socket) => {
    socket.data.notesJoined = new Set();
    socket.data.notesBucket = { second: 0, count: 0 };

    const handler = (fn) => async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};

      try {
        await fn(payload ?? {}, reply);
      } catch (err) {
        console.error('Notes handler error:', err.message);
        reply({ ok: false, error: 'server_error' });
      }
    };

    socket.on(
      'notes:join',
      handler(async ({ roomId, sv }, reply) => {
        if (!isUuid(roomId)) {
          return reply({ ok: false, error: 'not_found' });
        }

        if (!(await isMember(roomId, socket.data.user.userId))) {
          return reply({ ok: false, error: 'forbidden' });
        }

        const session = await getSession(roomId);

        session.sockets.set(socket.id, socket);
        socket.data.notesJoined.add(roomId);
        socket.join(channel(roomId));

        reply({
          ok: true,
          update: Y.encodeStateAsUpdate(
            session.doc,
            toU8(sv) ?? undefined
          ),
          sv: Y.encodeStateVector(session.doc),
          contentLength: session.text.length,
        });
      })
    );

    socket.on(
      'notes:update',
      handler(async ({ roomId, update }, reply) => {
        const session = sessions.get(roomId);

        if (!session || !session.sockets.has(socket.id)) {
          return reply({ ok: false, error: 'not_joined' });
        }

        if (!(await isMember(roomId, socket.data.user.userId))) {
          socket.emit('notes:revoked', { roomId });
          await leave(socket, session);
          return reply({ ok: false, error: 'forbidden' });
        }

        const bytes = toU8(update);

        if (!bytes || bytes.length > MAX_UPDATE_BYTES) {
          return reply({ ok: false, error: 'bad_update' });
        }

        if (rateLimited(socket)) {
          return reply({ ok: false, error: 'rate_limited' });
        }

        try {
          Y.applyUpdate(session.doc, bytes, socket.id);
        } catch {
          return reply({ ok: false, error: 'bad_update' });
        }

        if (session.text.length > MAX_NOTES_LENGTH) {
          session.doc.transact(() => {
            session.text.delete(
              MAX_NOTES_LENGTH,
              session.text.length - MAX_NOTES_LENGTH
            );
          }, null);
        }

        reply({ ok: true });
      })
    );

    socket.on(
      'notes:leave',
      handler(async ({ roomId }, reply) => {
        const session = sessions.get(roomId);

        if (session) await leave(socket, session);

        reply({ ok: true });
      })
    );

    socket.on('disconnect', async () => {
      for (const roomId of [...socket.data.notesJoined]) {
        const session = sessions.get(roomId);

        if (session) {
          await leave(socket, session).catch((err) =>
            console.error('Notes leave failed:', err.message)
          );
        }
      }
    });
  });

  async function shutdown() {
    await Promise.all(
      [...sessions.values()].map((session) => flush(session))
    );

    for (const session of [...sessions.values()]) {
      destroySession(session);
    }
  }

  return { shutdown, sessions };
}
