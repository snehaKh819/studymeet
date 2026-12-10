
import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import * as Y from 'yjs';
import './css/notes.css';

const MAX_NOTES_LENGTH = 200000;

function toUint8Array(value) {
  if (value instanceof Uint8Array) {
    return value;
  }

  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }

  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(
      value.buffer,
      value.byteOffset,
      value.byteLength
    );
  }

  if (Array.isArray(value)) {
    return Uint8Array.from(value);
  }

  throw new TypeError('Invalid binary Notes update.');
}

function NotesPanel({ roomId }) {
  const [content, setContent] = useState('');
  const [status, setStatus] = useState('connecting');
  const [error, setError] = useState('');

  const socketRef = useRef(null);
  const docRef = useRef(null);
  const joinedRef = useRef(false);

  useEffect(() => {
    if (!roomId) {
      setStatus('error');
      setError('Room ID is missing.');
      return undefined;
    }

    const doc = new Y.Doc();
    const notesText = doc.getText('content');

    docRef.current = doc;
    joinedRef.current = false;

    let disposed = false;

    const socket = io({
      path: '/collab/socket.io',
      withCredentials: true,
      transports: ['websocket'],
    });

    socketRef.current = socket;

    const syncContent = () => {
      if (!disposed) {
        setContent(notesText.toString());
      }
    };

    const handleDocumentUpdate = (update, origin) => {
      syncContent();

      if (origin === 'remote' || origin === 'initial') {
        return;
      }

      if (!joinedRef.current || !socket.connected) {
        return;
      }

      socket.timeout(10000).emit(
        'notes:update',
        { roomId, update },
        (err, response) => {
          if (disposed) return;

          if (err || !response?.ok) {
            setError(
              response?.error || 'Could not synchronize your changes.'
            );
          } else {
            setError('');
          }
        }
      );
    };

    const handleRemoteUpdate = (payload) => {
      if (
        !payload ||
        payload.roomId !== roomId ||
        !payload.update
      ) {
        return;
      }

      try {
        Y.applyUpdate(doc, toUint8Array(payload.update), 'remote');      
        } catch (err) {
        console.error('Failed to apply Notes update:', err);
        setError('Could not apply a remote update. Reconnecting may help.');
      }
    };

    const handleConnect = () => {
      if (disposed) return;

      joinedRef.current = false;
      setStatus('syncing');
      setError('');

      socket.timeout(10000).emit(
        'notes:join',
        {
          roomId,
          sv: Y.encodeStateVector(doc),
        },
        (err, response) => {
          if (disposed) return;

          if (err) {
            setStatus('error');
            setError('Notes synchronization timed out. Please retry.');
            return;
          }

          if (!response?.ok) {
            setStatus('error');

            const messages = {
              forbidden: 'You are not a member of this room.',
              not_found: 'This room could not be found.',
              server_error: 'The Notes service encountered an error.',
            };

            setError(
              messages[response?.error] ||
              'Could not join collaborative Notes.'
            );

            return;
          }

          joinedRef.current = true;

          try {
            console.log('Notes sync response:', {
                ok: response?.ok,
                updateType: response?.update?.constructor?.name,
                updateLength: response?.update?.length,
                updateIsArray: Array.isArray(response?.update),
                updatePreview: response?.update,
                svType: response?.sv?.constructor?.name,
            });
            if (response.update) {
                Y.applyUpdate(doc, toUint8Array(response.update), 'remote');
            }
            syncContent();
            setStatus('connected');
            setError('');
          } catch (applyError) {
            console.error('Notes initial synchronization failed:', applyError);
            joinedRef.current = false;
            setStatus('error');
            setError('Could not load the saved notes.');
          }
        }
      );
    };

    const handleDisconnect = () => {
      joinedRef.current = false;

      if (!disposed) {
        setStatus('reconnecting');
      }
    };

    const handleConnectError = (err) => {
      if (disposed) return;

      console.error('Notes connection error:', err.message);
      setStatus('error');
      setError('Unable to connect to collaborative Notes.');
    };

    const handleRevoked = (payload) => {
      if (payload?.roomId !== roomId) return;

      joinedRef.current = false;
      setStatus('error');
      setError('Your room access has been revoked.');
    };

    doc.on('update', handleDocumentUpdate);

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('connect_error', handleConnectError);
    socket.on('notes:update', handleRemoteUpdate);
    socket.on('notes:revoked', handleRevoked);

    return () => {
      disposed = true;
      joinedRef.current = false;

      if (socket.connected) {
        socket.emit('notes:leave', { roomId });
      }

      socket.disconnect();
      doc.off('update', handleDocumentUpdate);
      doc.destroy();

      socketRef.current = null;
      docRef.current = null;
    };
  }, [roomId]);

  const handleChange = (event) => {
    const nextValue = event.target.value;

    if (
      !joinedRef.current ||
      !docRef.current
    ) {
      return;
    }

    const text = docRef.current.getText('content');
    const currentValue = text.toString();

    if (nextValue.length > MAX_NOTES_LENGTH) {
      return;
    }

    let prefix = 0;

    while (
      prefix < currentValue.length &&
      prefix < nextValue.length &&
      currentValue[prefix] === nextValue[prefix]
    ) {
      prefix++;
    }

    let suffix = 0;

    while (
      suffix < currentValue.length - prefix &&
      suffix < nextValue.length - prefix &&
      currentValue[currentValue.length - 1 - suffix] ===
        nextValue[nextValue.length - 1 - suffix]
    ) {
      suffix++;
    }

    const deleteCount = currentValue.length - prefix - suffix;
    const insertedText = nextValue.slice(
      prefix,
      nextValue.length - suffix
    );

    docRef.current.transact(() => {
      if (deleteCount > 0) {
        text.delete(prefix, deleteCount);
      }

      if (insertedText.length > 0) {
        text.insert(prefix, insertedText);
      }
    }, 'local');
  };

  const statusLabel = {
    connecting: 'Connecting...',
    syncing: 'Synchronizing...',
    connected: 'Connected',
    reconnecting: 'Reconnecting...',
    error: 'Connection problem',
  }[status];

  return (
    <div className="notes-panel">
      <div className="notes-toolbar">
        <div className="notes-status">
          <span
            className={`notes-status-dot notes-status-${status}`}
          />
          <span>{statusLabel}</span>
        </div>

        <span className="notes-character-count">
          {content.length.toLocaleString()} / 200,000
        </span>
      </div>

      {error && (
        <div className="notes-error" role="alert">
          {error}
        </div>
      )}

      <textarea
        className="notes-editor"
        value={content}
        onChange={handleChange}
        placeholder="Start writing your shared room notes..."
        disabled={status !== 'connected'}
        maxLength={MAX_NOTES_LENGTH}
        spellCheck="true"
      />

      <div className="notes-footer">
        Changes synchronize with other room participants automatically.
      </div>
    </div>
  );
}

export default NotesPanel;
