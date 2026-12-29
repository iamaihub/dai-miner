import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import {
  materializeAttachment, materializeAttachments, applyAttachmentsToMessages,
  classifyAttachment, MAX_ATTACHMENT_BYTES, isVisionModelName,
  attachmentBypassesRouter, stripUnseenFileNote, stripUnseenFileNotesFromMessages,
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

  it('strips the unseen-file stub and keeps the question and the image path', () => {
    const dataUrl = `data:image/png;base64,${tinyPng.toString('base64')}`;
    const { files } = materializeAttachments([{ name: '4.png', dataUrl }]);
    for (const f of files) if (f.path) created.push(f.path);
    const stub = 'What do you see on the image?\n\n[Attached file: 4.png]\nWhat it is: No description yet.';
    const { messages, hasImages } = applyAttachmentsToMessages(
      [{ role: 'user', content: stub }],
      files,
    );
    const user = messages.find(m => m.role === 'user');
    expect(hasImages).toBe(true);
    expect(user.content).toBe('What do you see on the image?');
    expect(user.attachments).toHaveLength(1);
    expect(user.attachments[0].path).toBeTruthy();
  });

  it('keeps a text preview, including one with no description', () => {
    const brief = '[Attached file: n.md]\nWhat it is: No description yet.\nPreview:\nhello notes';
    const { messages, hasImages } = applyAttachmentsToMessages(
      [{ role: 'user', content: brief }],
      [{ kind: 'text', name: 'n.md', text: 'hello notes', bytes: 11 }],
    );
    const user = messages.find(m => m.role === 'user');
    expect(hasImages).toBe(false);
    expect(user.content).toContain('Preview:\nhello notes');
    expect(user.content).toContain('No description yet.');
    expect(user.content).toContain('```\nhello notes\n```');
    expect(user.attachments).toBeUndefined();
  });

  it('strips an image stub and still inlines a text file on a mixed turn', () => {
    const dataUrl = `data:image/png;base64,${tinyPng.toString('base64')}`;
    const { files } = materializeAttachments([
      { name: 'n.md', content: 'full notes' },
      { name: '4.png', dataUrl },
    ]);
    for (const f of files) if (f.path) created.push(f.path);
    const brief = [
      'Look at both.',
      '[Attached file: n.md]\nWhat it is: No description yet.\nPreview:\nfull',
      '[Attached file: 4.png]\nWhat it is: No description yet.',
    ].join('\n\n');
    const { messages, hasImages } = applyAttachmentsToMessages(
      [{ role: 'user', content: brief }],
      files,
    );
    const user = messages.find(m => m.role === 'user');
    expect(hasImages).toBe(true);
    expect(user.content).toContain('Look at both.');
    expect(user.content).toContain('Preview:\nfull');
    expect(user.content).toContain('full notes');
    expect(user.content).not.toMatch(/\[Attached file: 4\.png\]/);
    expect(user.attachments).toHaveLength(1);
  });

  it('recognises vision model ids and leaves text models alone', () => {
    expect(isVisionModelName('qwen3vl-2b')).toBe(true);
    expect(isVisionModelName('qwen3.5-2b-mm')).toBe(true);
    expect(isVisionModelName('gemma4-2b-mm')).toBe(true);
    expect(isVisionModelName('smolvlm2-500m')).toBe(true);
    expect(isVisionModelName('qwen3-1.7b')).toBe(false);
    expect(isVisionModelName('qwen3-27b')).toBe(false);
    expect(isVisionModelName('qwen3-35b')).toBe(false);
  });

  it('bypasses the router for image and audio, not for text', () => {
    expect(attachmentBypassesRouter([{ kind: 'image' }])).toBe(true);
    expect(attachmentBypassesRouter([{ kind: 'audio', path: '/tmp/a.wav' }])).toBe(true);
    expect(attachmentBypassesRouter([{ kind: 'text' }, { kind: 'image' }])).toBe(true);
    expect(attachmentBypassesRouter([{ kind: 'text', name: 'n.md' }])).toBe(false);
    expect(attachmentBypassesRouter([])).toBe(false);
    const history = stripUnseenFileNotesFromMessages([
      { role: 'user', content: 'Earlier.\n\n[Attached file: 4.png]\nWhat it is: No description yet.' },
      { role: 'assistant', content: 'A guess.' },
    ]);
    expect(history[0].content).toBe('Earlier.');
    expect(history[1].content).toBe('A guess.');
    expect(stripUnseenFileNote('What it is: a party dog')).toBe('What it is: a party dog');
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
