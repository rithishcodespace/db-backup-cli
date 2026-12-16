import { createHash, createCipheriv, randomBytes } from 'crypto';
import { Transform } from 'stream';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;

export class ChecksumTransform extends Transform {
  private hash = createHash('sha256');
  private size = 0;

  _transform(chunk: Buffer, _encoding: string, callback: Function) {
    this.hash.update(chunk);
    this.size += chunk.length;
    callback(null, chunk);
  }

  getChecksum(): string {
    return this.hash.digest('hex');
  }

  getSize(): number {
    return this.size;
  }
}

export class EncryptionTransform extends Transform {
  private cipher: any;
  private iv: Buffer;
  private keyBuffer: Buffer;
  private tag: Buffer | null = null;
  private isFinalized = false;

  constructor(key: string) {
    super();
    this.iv = randomBytes(IV_LENGTH);
    this.keyBuffer = Buffer.from(key, 'hex');
    this.cipher = createCipheriv(ALGORITHM, this.keyBuffer, this.iv);

    this.cipher.on('error', (err: Error) => this.emit('error', err));
  }

  _transform(chunk: Buffer, _encoding: string, callback: Function) {
    try {
      const encrypted = this.cipher.update(chunk);
      callback(null, encrypted);
    } catch (err) {
      callback(err);
    }
  }

  _flush(callback: Function) {
    try {
      if (!this.isFinalized) {
        const final = this.cipher.final();
        this.tag = this.cipher.getAuthTag();
        this.isFinalized = true;
        if (final.length > 0) {
          callback(null, final);
        } else {
          callback(null);
        }
      } else {
        callback(null);
      }
    } catch (err) {
      callback(err);
    }
  }

  getEncryptionMetadata() {
    return {
      iv: this.iv.toString('base64'),
      tag: this.tag ? this.tag.toString('base64') : null,
      algorithm: ALGORITHM,
    };
  }
}

