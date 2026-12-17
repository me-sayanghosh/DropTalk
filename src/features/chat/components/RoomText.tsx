'use client';

import React from 'react';
import { useRoomText } from '../../../shared/utils/sealedRoomText';

/** A group's topic or description, opened with the room key when it is sealed. */
export default function RoomText({
  roomId,
  value,
  lockedText = '🔒 Encrypted',
}: {
  roomId?: string;
  value?: string;
  lockedText?: string;
}) {
  const { text, locked } = useRoomText(roomId, value);
  return <>{locked ? lockedText : text}</>;
}
