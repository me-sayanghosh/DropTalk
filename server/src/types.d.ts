import 'express';
import 'socket.io';
import 'mongoose';

export interface AuthUserContext {
  id: string;
  username: string;
  name?: string;
  profileImage?: string;
  avatar?: string;
  publicKeyJwk?: unknown;
  privacySettings?: {
    showOnlineStatus?: boolean;
    showProfilePicture?: boolean;
    readReceipts?: boolean;
    lastSeen?: string;
    online?: string;
    blockedUsers?: unknown[];
  };
}

declare global {
  namespace Express {
    interface Request {
      user?: any;
      room?: any;
      roomMember?: any;
      file?: any;
      files?: any;
    }
  }
}

declare module 'socket.io' {
  interface Socket {
    user?: AuthUserContext;
  }
  interface RemoteSocket<EmitEvents, SocketData> {
    user?: AuthUserContext;
  }
}

declare module 'mongoose' {
  interface Document {
    toClient?: (...args: any[]) => any;
    toSummary?: (...args: any[]) => any;
    [key: string]: any;
  }
}
