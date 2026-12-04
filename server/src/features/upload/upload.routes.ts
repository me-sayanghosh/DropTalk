import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { requireAuth } from '../../shared/middleware/auth';
import { getErrorMessage } from '../../shared/utils/helpers';
import type { UploadedFileInfo } from '../../types';

const router = Router();

// Vercel serverless mounts a read-only filesystem outside /tmp
const isVercel = Boolean(process.env.VERCEL);
const uploadsDir = isVercel
  ? path.join('/tmp', 'uploads')
  : path.join(process.cwd(), 'uploads');

try {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
} catch (err) {
  console.warn(`[upload] Could not create uploads directory at ${uploadsDir}:`, getErrorMessage(err));
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${uuidv4()}${ext}`);
  },
});

const allowedMimeTypes = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml',
  'application/pdf', 'text/plain',
  'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm', 'audio/mp4', 'audio/x-m4a', 'audio/aac',
  'video/mp4', 'video/webm', 'video/quicktime',
];

const fileFilter: multer.Options['fileFilter'] = (_req, file, cb) => {
  if (allowedMimeTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error(`Invalid file type: ${file.mimetype}`));
  }
};

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter,
});

function getFileType(mimeType: string, filename: string) {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';

  const ext = path.extname(filename).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'].includes(ext)) return 'image';
  if (['.mp4', '.webm', '.mov', '.avi', '.mkv'].includes(ext)) return 'video';
  if (['.mp3', '.wav', '.ogg', '.m4a', '.aac'].includes(ext)) return 'audio';

  return 'document';
}

function serializeUploadedFile(file: UploadedFileInfo) {
  return {
    url: `/uploads/${file.filename}`,
    filename: file.originalname,
    fileType: getFileType(file.mimetype, file.originalname),
    mimeType: file.mimetype,
    size: file.size,
  };
}

router.use(requireAuth);

router.post('/', upload.single('file'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    res.json({ ok: true, attachment: serializeUploadedFile(req.file) });
  } catch (err) {
    console.error('[upload] single error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/multiple', upload.array('files', 5), (req, res) => {
  try {
    const files = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) {
      return res.status(400).json({ error: 'No files uploaded' });
    }
    res.json({ ok: true, attachments: files.map(serializeUploadedFile) });
  } catch (err) {
    console.error('[upload] multiple error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof multer.MulterError) {
    const mErr = err as { code?: string; message?: string };
    if (mErr.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File size limit exceeded (max 50MB)' });
    }
    if (mErr.code === 'LIMIT_FILE_COUNT' || mErr.code === 'LIMIT_UNEXPECTED_FILE') {
      return res.status(400).json({ error: 'Too many files uploaded (max 5)' });
    }
    return res.status(400).json({ error: mErr.message || 'File upload error' });
  }
  if (err) {
    return res.status(400).json({ error: getErrorMessage(err, 'File upload error') });
  }
  next();
});

export default router;
