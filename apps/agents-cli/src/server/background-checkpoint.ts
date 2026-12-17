import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = NONCE_BYTES + TAG_BYTES;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_LENGTH = Math.ceil((HEADER_BYTES + MAX_BYTES) * 4 / 3);
const FAILURE = "检查点处理失败";

/** 拒绝无法无损编码的身份，避免不同标识被替换成相同的 UTF-8 字节。 */
function aad(identity: string): Buffer {
  const bytes = Buffer.from(identity, "utf8");
  if (bytes.toString("utf8") !== identity) throw new Error(FAILURE);
  return bytes;
}

/** 将 JSON 检查点与调用方提供的身份绑定，身份不写入密文。 */
export class CheckpointCipher {
  readonly #key: Buffer;

  /** 仅接受完整的 256 位十六进制密钥。 */
  constructor(key: string) {
    if (typeof key !== "string" || !/^[0-9a-fA-F]{64}$/.test(key)) throw new Error(FAILURE);
    this.#key = Buffer.from(key, "hex");
  }

  /** 返回随机数、认证标签和密文拼接后的无填充 Base64URL 文本。 */
  seal(value: unknown, identity: string): string {
    try {
      const json = JSON.stringify(value);
      if (json === undefined || Buffer.byteLength(json) > MAX_BYTES) throw new Error(FAILURE);
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv(ALGORITHM, this.#key, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(aad(identity));
      const body = cipher.update(json, "utf8");
      const tail = cipher.final();
      return Buffer.concat([nonce, cipher.getAuthTag(), body, tail]).toString("base64url");
    } catch {
      throw new Error(FAILURE);
    }
  }

  /** 解码前限制输入长度，仅在认证通过后解析并返回 JSON。 */
  open(text: string, identity: string): unknown {
    try {
      if (typeof text !== "string" || text.length > MAX_TEXT_LENGTH) throw new Error(FAILURE);
      const data = Buffer.from(text, "base64url");
      if (data.length <= HEADER_BYTES || data.toString("base64url") !== text) throw new Error(FAILURE);
      const nonce = data.subarray(0, NONCE_BYTES);
      const decipher = createDecipheriv(ALGORITHM, this.#key, nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(aad(identity));
      decipher.setAuthTag(data.subarray(NONCE_BYTES, HEADER_BYTES));
      const body = decipher.update(data.subarray(HEADER_BYTES));
      return JSON.parse(Buffer.concat([body, decipher.final()]).toString("utf8"));
    } catch {
      throw new Error(FAILURE);
    }
  }
}
