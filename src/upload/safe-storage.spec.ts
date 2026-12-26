import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { detectFile, safeStorage } from './safe-storage';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200_000, 7)]);
const mp4 = (brand: string) => Buffer.from(`\0\0\0\x20ftyp${brand}\0\0\0\0`, 'latin1');

describe('safeStorage', () => {
  let root: string;
  const previous = process.env.UPLOAD_ROOT;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'orion-upload-')); process.env.UPLOAD_ROOT = root; });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); if (previous === undefined) delete process.env.UPLOAD_ROOT; else process.env.UPLOAD_ROOT = previous; });
  const store = (chunks: Buffer[], originalname: string, fieldname = 'image') => new Promise<any>((resolve, reject) =>
    safeStorage({ folder: 'essai', videoFields: ['video'] })._handleFile({} as any, { fieldname, originalname, stream: Readable.from(chunks) } as any, (error, info) => error ? reject(error) : resolve(info)));

  it('garde une vraie image intacte, même reçue octet par octet, et choisit son extension', async () => {
    const chunks = [...Array.from(PNG.subarray(0, 20), (byte) => Buffer.from([byte])), PNG.subarray(20)];
    const saved = await store(chunks, 'photo.html');
    expect(saved).toMatchObject({ originalname: 'photo.png', mimetype: 'image/png', size: PNG.length });
    expect(saved.filename).toMatch(/\.png$/);
    expect(readFileSync(saved.path).equals(PNG)).toBe(true);
  });

  it.each([['page web', '<html><script>alert(1)</script></html>'], ['SVG', '<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>'], ['fichier vide', '']])('refuse une fausse image (%s) sans rien écrire', async (_label, content) => {
    await expect(store(content ? [Buffer.from(content)] : [], 'photo.png')).rejects.toThrow('JPG, PNG ou WebP');
    expect(readdirSync(root)).toEqual([]);
  });

  it('distingue photo et vidéo', async () => {
    expect(detectFile(mp4('isom'))?.mimetype).toBe('video/mp4');
    expect(detectFile(mp4('qt  '))?.extension).toBe('.mov');
    expect(detectFile(mp4('heic'))).toBeNull();
    await expect(store([PNG], 'film.mp4', 'video')).rejects.toThrow('Format vidéo');
    await expect(store([mp4('isom')], 'photo.jpg')).rejects.toThrow('JPG, PNG ou WebP');
  });
});
