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

export interface UploadedFileInfo {
  filename: string;
  originalname: string;
  mimetype: string;
  size: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUserContext;
      room?: any;
      roomMember?: any;
      file?: UploadedFileInfo;
      files?: UploadedFileInfo[] | { [fieldname: string]: UploadedFileInfo[] };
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
