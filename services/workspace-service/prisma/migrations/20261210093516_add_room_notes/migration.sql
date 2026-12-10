-- CreateTable
CREATE TABLE "room_notes" (
    "id" TEXT NOT NULL,
    "room_id" TEXT NOT NULL,
    "content" TEXT NOT NULL DEFAULT '',
    "yjs_state" BYTEA,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "room_notes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "room_notes_room_id_key" ON "room_notes"("room_id");
