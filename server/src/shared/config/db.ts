import mongoose from 'mongoose';

interface MemoryServerHandle {
  getUri(): string;
  stop(): Promise<void>;
}

let memoryServer: MemoryServerHandle | null = null;
let cachedConnectionPromise: Promise<typeof mongoose> | null = null;

function maskMongoUri(uri?: string): string {
  if (!uri) return 'default URI';
  return uri.replace(/:\/\/([^:@/]+):([^@/]+)@/, '://$1:***@');
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function connectDB(uri?: string): Promise<typeof mongoose> {
  if (mongoose.connection && mongoose.connection.readyState === 1) {
    return mongoose;
  }

  if (cachedConnectionPromise) {
    return cachedConnectionPromise;
  }

  const targetUri = uri || process.env.MONGODB_URI;
  const isServerlessOrProd = Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');

  if (!targetUri && isServerlessOrProd) {
    throw new Error('MONGODB_URI environment variable is not defined.');
  }

  mongoose.set('strictQuery', true);

  cachedConnectionPromise = (async () => {
    try {
      if (targetUri) {
        await mongoose.connect(targetUri, {
          serverSelectionTimeoutMS: 5000,
          bufferCommands: false,
        });
        console.log(`[db] connected: ${mongoose.connection.name}`);
        return mongoose;
      }
      throw new Error('No MongoDB URI provided');
    } catch (err: unknown) {
      console.warn(`[db] could not connect to ${maskMongoUri(targetUri)}: ${getErrorMessage(err)}`);

      // Fail fast in production/serverless so callers receive the real connection error
      if (isServerlessOrProd) {
        cachedConnectionPromise = null;
        throw err;
      }

      console.warn('[db] falling back to in-memory MongoDB (mongodb-memory-server)...');
      try {
        if (!memoryServer) {
          const pkg = 'mongodb-memory-server';
          const { MongoMemoryServer } = await import(/* webpackIgnore: true */ pkg);
          memoryServer = await MongoMemoryServer.create();
        }
        const memUri = memoryServer.getUri();
        await mongoose.connect(memUri, { bufferCommands: false });
        console.log(`[db] connected to in-memory MongoDB at ${memUri}`);
        return mongoose;
      } catch (fallbackErr: unknown) {
        cachedConnectionPromise = null;
        console.error('[db] in-memory fallback also failed:', getErrorMessage(fallbackErr));
        throw err;
      }
    }
  })().finally(() => {
    if (mongoose.connection.readyState !== 1) {
      cachedConnectionPromise = null;
    }
  });

  return cachedConnectionPromise;
}

export async function closeDB(): Promise<void> {
  cachedConnectionPromise = null;
  await mongoose.disconnect();
  if (memoryServer) {
    await memoryServer.stop();
    memoryServer = null;
  }
}
