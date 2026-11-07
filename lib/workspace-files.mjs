import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isPathInside } from './platform-config.mjs';

export class WorkspaceFiles {
  constructor({ workspaceRoot, uploadDirectory, maxUploadBytes = 20 * 1024 * 1024,
    maxPreviewBytes = 512 * 1024 }) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.uploadDirectory = path.resolve(uploadDirectory);
    this.maxUploadBytes = maxUploadBytes;
    this.maxPreviewBytes = maxPreviewBytes;
  }

  async resolve(request, { uploadsOnly = false } = {}) {
    if (request?.hostId && request.hostId !== 'local') throw new Error('网页目前只能打开本机文件。');
    let input = request?.path;
    if (typeof input !== 'string' || !input) throw new Error('没有提供文件路径。');
    if (input.startsWith('file:')) input = fileURLToPath(input);
    let file;
    try { file = await fs.realpath(path.resolve(request.cwd || this.workspaceRoot, input)); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const missing = new Error('文件不存在或已移动，请刷新后重新选择。');
      missing.code = 'ENOENT';
      throw missing;
    }
    const roots = uploadsOnly ? [this.uploadDirectory] : [this.workspaceRoot, this.uploadDirectory];
    let allowed = false;
    for (const root of roots) {
      try { if (isPathInside(await fs.realpath(root), file)) { allowed = true; break; } }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (!allowed) throw new Error(uploadsOnly ? '请选择网页已上传的附件。'
      : `请选择 ${this.workspaceRoot} 下的文件，或网页已上传的附件。`);
    const info = await fs.stat(file);
    if (!info.isFile()) throw new Error('该路径不是文件。');
    return { file, info };
  }

  async preview(request) {
    let resolved;
    try { resolved = await this.resolve(request); }
    catch (error) {
      const stripped = request?.path?.replace(/^([ab])[\\/]/u, '');
      if (error.code !== 'ENOENT' || stripped === request?.path) throw error;
      resolved = await this.resolve({ ...request, path: stripped });
    }
    const { file, info } = resolved;
    const handle = await fs.open(file, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(info.size, this.maxPreviewBytes));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const content = buffer.subarray(0, bytesRead);
      if (content.includes(0)) throw new Error('该文件是二进制文件，网页目前不能显示文本预览。');
      return { path: file, title: path.basename(file), text: content.toString('utf8'),
        line: Math.max(1, Number(request.line ?? request.lineNumber ?? 1) || 1),
        truncated: info.size > bytesRead };
    } finally { await handle.close(); }
  }

  async readBinary(request) {
    const { file, info } = await this.resolve(request);
    if (info.size > this.maxUploadBytes) throw new Error('文件超过 20 MB，无法作为图片附件读取。');
    const handle = await fs.open(file, 'r');
    try {
      const buffer = Buffer.alloc(this.maxUploadBytes + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > this.maxUploadBytes) throw new Error('文件超过 20 MB，无法作为图片附件读取。');
      return { contentsBase64: buffer.subarray(0, size).toString('base64') };
    } finally { await handle.close(); }
  }

  async upload(name, stream) {
    if (typeof name !== 'string' || !name || name.length > 240 || /[\r\n\0]/u.test(name)) {
      throw new Error('附件文件名无效。');
    }
    const label = path.basename(name.replaceAll('\\', '/'));
    let safeName = label.replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_').replace(/[ .]+$/u, '');
    if (!safeName || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(safeName)) safeName = 'attachment-' + safeName;
    const directory = path.join(this.uploadDirectory, randomUUID());
    const destination = path.join(directory, safeName);
    await fs.mkdir(directory, { recursive: true });
    const handle = await fs.open(destination, 'wx');
    let size = 0;
    try {
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > this.maxUploadBytes) throw new Error('每个附件最大支持 20 MB。');
        await handle.writeFile(chunk);
      }
    } catch (error) {
      await handle.close();
      await fs.rm(destination, { force: true });
      throw error;
    }
    await handle.close();
    // Upload roots may use Windows short paths or directory links. Keep the
    // descriptor's identity consistent with resolve() and picker validation.
    const canonical = await fs.realpath(destination);
    return { label, path: canonical, fsPath: canonical };
  }

  async validatePickedFiles(files, options = {}) {
    if (!Array.isArray(files) || files.length > 10 || (options.allowMultiple === false && files.length > 1)) {
      throw new Error('附件数量无效，最多一次选择 10 个文件。');
    }
    const accepted = (options.acceptedFileExtensions ?? []).map(ext => '.' + String(ext).replace(/^\./u, '').toLowerCase());
    const result = [];
    for (const item of files) {
      const { file, info } = await this.resolve({ path: item?.fsPath }, { uploadsOnly: true });
      if (item.path !== file || info.size > this.maxUploadBytes) throw new Error('附件路径或大小无效。');
      const extension = path.extname(file).toLowerCase();
      if (options.imagesOnly && !['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tiff', '.tif', '.avif', '.heic', '.svg'].includes(extension)) {
        throw new Error('请选择图片文件。');
      }
      if (accepted.length && !accepted.includes(extension)) throw new Error('该附件格式不在允许的文件类型中。');
      result.push({ label: path.basename(file), path: file, fsPath: file });
    }
    return result;
  }
}
