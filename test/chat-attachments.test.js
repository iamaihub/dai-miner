import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import {
  materializeAttachment, materializeAttachments, applyAttachmentsToMessages,
  classifyAttachment, MAX_ATTACHMENT_BYTES,
} from '../src/ai/chat-attachments.js';

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('chat-attachments', () => {
  const created = [];

  afterAll(() => {
    for (const p of created) { try { fs.unlinkSync(p); } catch { /* */ } }
  });

  it('classifies text and image by extension/mime', () => {
    expect(classifyAttachment('notes.txt', 'text/plain')).toBe('text');
    expect(classifyAttachment('photo.PNG', '')).toBe('image');
    expect(classifyAttachment('x.bin', 'application/octet-stream')).toBe('unsupported');
    expect(classifyAttachment('clip.wav', '')).toBe('audio');
    expect(classifyAttachment('clip.bin', 'audio/mpeg')).toBe('audio');
  });

  it('materializes text content', () => {
    const f = materializeAttachment({ name: 'a.txt', content: 'hello world' });
    expect(f.kind).toBe('text');
    expect(f.text).toContain('hello');
  });

  it('materializes image dataUrl to a real path', () => {
    const dataUrl = `data:image/png;base64,${tinyPng.toString('base64')}`;
    const f = materializeAttachment({ name: 'dot.png', dataUrl });
    expect(f.kind).toBe('image');
    expect(f.path).toBeTruthy();
    expect(fs.existsSync(f.path)).toBe(true);
    created.push(f.path);
  });

  it('rejects files over 1 MB', () => {
    const big = Buffer.alloc(MAX_ATTACHMENT_BYTES + 10, 1);
    expect(() => materializeAttachment({
      name: 'big.bin',
      contentBase64: big.toString('base64'),
      mime: 'text/plain',
    })).toThrow(/too large/i);
  });

  it('applyAttachmentsToMessages inlines text and attaches image paths', () => {
    const dataUrl = `data:image/png;base64,${tinyPng.toString('base64')}`;
    const { files } = materializeAttachments([
      { name: 'a.txt', content: 'secret sauce' },
      { name: 'dot.png', dataUrl },
    ]);
    for (const f of files) if (f.path) created.push(f.path);

    const { messages, hasImages } = applyAttachmentsToMessages(
      [{ role: 'user', content: 'what is this?' }],
      files,
    );
    expect(hasImages).toBe(true);
    const user = messages.find(m => m.role === 'user');
    expect(user.content).toMatch(/secret sauce/);
    expect(user.attachments?.length).toBe(1);
    expect(user.attachments[0].path).toBeTruthy();
  });

  it('keeps audio off the vision attachment list', () => {
    const dataUrl = `data:audio/wav;base64,${Buffer.from('RIFFfake').toString('base64')}`;
    const { files } = materializeAttachments([{ name: 'clip.wav', mime: 'audio/wav', dataUrl }]);
    expect(files).toHaveLength(1);
    expect(files[0].kind).toBe('audio');
    expect(files[0].path).toMatch(/\.wav$/);
    created.push(files[0].path);

    const { messages, hasImages, hasAudio } = applyAttachmentsToMessages(
      [{ role: 'user', content: 'what was said?' }],
      files,
    );
    const user = messages.find(m => m.role === 'user');
    expect(hasImages).toBe(false);
    expect(hasAudio).toBe(true);
    expect(user.attachments).toBeUndefined();
    expect(user.mediaFiles?.[0]?.kind).toBe('audio');
    expect(user.content).toBe('what was said?');
  });

  it('accepts a MediaRecorder webm data URL that includes codec parameters', () => {
    const bytes = Buffer.from('webm-bytes');
    const dataUrl = `data:audio/webm;codecs=opus;base64,${bytes.toString('base64')}`;
    const { files } = materializeAttachments([{ name: 'voice.webm', mime: 'audio/webm;codecs=opus', dataUrl }]);
    expect(files).toHaveLength(1);
    expect(files[0].kind).toBe('audio');
    expect(files[0].mime).toBe('audio/webm');
    expect(files[0].bytes).toBe(bytes.length);
    expect(files[0].path).toMatch(/\.webm$/);
    created.push(files[0].path);
  });
});
