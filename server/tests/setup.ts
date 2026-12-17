import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo;

export async function setupMongo() {
  // Parallel test files each start their own server and can pick the same free port
  // ("Port already in use"). That is a race in the test harness, so just try again.
  let lastError: unknown;
  for (let attempt = 0; attempt < 5 && !mongo; attempt++) {
    try {
      mongo = await MongoMemoryServer.create();
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 200 + Math.random() * 500));
    }
  }
  if (!mongo) throw lastError;
  const uri = mongo.getUri();
  await mongoose.connect(uri);
  return uri;
}

export async function teardownMongo() {
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
}

export function randomSuffix() {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}
