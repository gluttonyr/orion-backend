import { BadRequestException } from '@nestjs/common';
import type { Request } from 'express';
import type { StorageEngine } from 'multer';
import { createWriteStream, mkdirSync, unlink } from 'fs';
import { basename, extname, join } from 'path';
import { randomUUID } from 'crypto';
import { getUploadRoot } from './upload-root';

const MB = 1024 * 1024;
export const IMAGE_LIMITS = { fileSize: 5 * MB };

export type DetectedFile = { kind: 'image' | 'video'; extension: string; mimetype: string };

/** Reconnaît un fichier à ses premiers octets : le nom et le type annoncés par l'appareil ne prouvent rien. */
export function detectFile(head: Buffer): DetectedFile | null {
  const ascii = (start: number, end: number) => head.toString('latin1', start, end);
  const image = (extension: string, type = extension.slice(1)): DetectedFile => ({ kind: 'image', extension, mimetype: `image/${type}` });
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return image('.jpg', 'jpeg');
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return image('.png');
  if (ascii(0, 4) === 'GIF8') return image('.gif');
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return image('.webp');
  if (head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return { kind: 'video', extension: '.webm', mimetype: 'video/webm' };
  const box = ascii(4, 8);
  if (box === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand === 'avif' || brand === 'avis') return image('.avif');
    if (/^(hei|hev|mif1|msf1)/.test(brand)) return null; // HEIC : illisible dans la plupart des navigateurs.
    return brand === 'qt  ' ? { kind: 'video', extension: '.mov', mimetype: 'video/quicktime' } : { kind: 'video', extension: '.mp4', mimetype: 'video/mp4' };
  }
  if (['moov', 'mdat', 'wide', 'free', 'skip'].includes(box)) return { kind: 'video', extension: '.mov', mimetype: 'video/quicktime' };
  return null;
}

type Options = { folder?: string; prefix?: string; videoFields?: string[] };

/** Enregistre seulement de vraies images (ou vidéos, pour les champs indiqués), avec une extension choisie par le serveur. */
export function safeStorage({ folder = '', prefix = '', videoFields = [] }: Options = {}): StorageEngine {
  return {
    _handleFile(_req: Request, file, callback) {
      const wanted = videoFields.includes(file.fieldname) ? 'video' : 'image';
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (error: Error | null, info?: Partial<Express.Multer.File>) => {
        if (done) return;
        done = true;
        callback(error, info);
      };
      const start = () => {
        file.stream.off('data', collect);
        file.stream.off('end', start);
        const head = Buffer.concat(chunks);
        const detected = detectFile(head);
        if (detected?.kind !== wanted) {
          file.stream.resume(); // Le reste de l'envoi est lu puis ignoré, sinon la réponse n'arriverait jamais.
          return finish(new BadRequestException(wanted === 'video' ? 'Format vidéo accepté : MP4, MOV ou WebM.' : 'Cette image n’est pas acceptée. Choisissez une photo JPG, PNG ou WebP.'));
        }
        // Résolu à chaque envoi : le volume monté après le démarrage peut masquer le dossier créé au lancement.
        const destination = join(getUploadRoot(), folder);
        mkdirSync(destination, { recursive: true });
        const filename = `${prefix}${Date.now()}-${randomUUID()}${detected.extension}`;
        const path = join(destination, filename);
        const output = createWriteStream(path);
        const fail = (error: Error) => { output.destroy(); unlink(path, () => finish(error)); };
        output.on('error', fail);
        file.stream.on('error', fail);
        output.on('finish', () => finish(null, {
          destination, filename, path, size: output.bytesWritten, mimetype: detected.mimetype,
          originalname: `${basename(file.originalname, extname(file.originalname))}${detected.extension}`,
        }));
        output.write(head);
        if (file.stream.readableEnded) output.end();
        else file.stream.pipe(output);
      };
      const collect = (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= 16) { file.stream.pause(); start(); }
      };
      file.stream.on('data', collect);
      file.stream.on('end', start);
      file.stream.once('error', finish);
    },
    _removeFile(_req: Request, file, callback) {
      if (!file.path) return callback(null);
      unlink(file.path, (error) => callback(error && (error as NodeJS.ErrnoException).code !== 'ENOENT' ? error : null));
    },
  };
}

/** Réglages d'un envoi d'images : vraies images, 5 Mo au plus. */
export const imageUpload = (options?: Options, limits = IMAGE_LIMITS) => ({ storage: safeStorage(options), limits });
