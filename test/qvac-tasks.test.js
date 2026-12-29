import { describe, it, expect } from 'vitest';
import { resolveQvacTask, normalizeTask, taskCatalog } from '../src/ai/qvac-tasks.js';

describe('resolveQvacTask', () => {
  it('lets an explicit task beat a slash command', () => {
    const spec = resolveQvacTask({ task: 'ocr', prompt: '/image a cat' });
    expect(spec.task).toBe('ocr');
  });

  it('parses translate with one or two language codes', () => {
    expect(resolveQvacTask({ prompt: '/translate es Hello there' })).toMatchObject({
      task: 'translate', to: 'es', from: null, text: 'Hello there',
    });
    expect(resolveQvacTask({ prompt: '/translate en fr good morning' })).toMatchObject({
      task: 'translate', from: 'en', to: 'fr', text: 'good morning',
    });
  });

  it('splits rerank documents on ||', () => {
    const spec = resolveQvacTask({ prompt: '/rerank cats || a dog || a kitten' });
    expect(spec.task).toBe('rerank');
    expect(spec.query).toBe('cats');
    expect(spec.documents).toEqual(['a dog', 'a kitten']);
  });

  it('leaves an unknown slash as chat', () => {
    expect(resolveQvacTask({ prompt: '/not-a-task hello' }).task).toBe('chat');
    expect(normalizeTask('nope')).toBe(null);
  });

  it('transcribes audio alone and injects a transcript when there is a question', () => {
    const audio = [{ kind: 'audio', path: '/tmp/a.wav' }];
    expect(resolveQvacTask({ prompt: '', files: audio }).task).toBe('transcribe');
    expect(resolveQvacTask({ prompt: 'Please analyze the attached file(s).', files: audio }).task).toBe('transcribe');
    const asked = resolveQvacTask({ prompt: 'What did they say about the price?', files: audio });
    expect(asked.task).toBe('chat');
    expect(asked.injectTranscript).toBe(true);
  });

  it('injects a transcript when an image is also attached', () => {
    const files = [
      { kind: 'audio', path: '/tmp/a.wav' },
      { kind: 'image', path: '/tmp/a.png' },
    ];
    const spec = resolveQvacTask({ prompt: '', files });
    expect(spec.task).toBe('chat');
    expect(spec.injectTranscript).toBe(true);
    const asked = resolveQvacTask({ prompt: 'What do you see, and what did they say?', files });
    expect(asked.task).toBe('chat');
    expect(asked.injectTranscript).toBe(true);
  });

  it('reads a plain request without a slash', () => {
    expect(resolveQvacTask({ prompt: 'translate to japanese: hello' })).toMatchObject({
      task: 'translate', to: 'ja', text: 'hello',
    });
    expect(resolveQvacTask({ prompt: 'how do you say good night in thai' })).toMatchObject({
      task: 'translate', to: 'th', text: 'good night',
    });
    expect(resolveQvacTask({ prompt: 'แปล hello เป็นภาษาญี่ปุ่น' })).toMatchObject({
      task: 'translate', to: 'ja', text: 'hello',
    });
    expect(resolveQvacTask({ prompt: 'read this aloud: the door is open' })).toMatchObject({
      task: 'tts', text: 'the door is open',
    });
    expect(resolveQvacTask({ prompt: 'draw a picture of a green miner' })).toMatchObject({
      task: 'image', text: 'a green miner',
    });
    expect(resolveQvacTask({ prompt: 'draw a cat' })).toMatchObject({
      task: 'image', text: 'a cat',
    });
    expect(resolveQvacTask({ prompt: 'draw conclusions about the fee' }).task).toBe('chat');
    expect(resolveQvacTask({ prompt: 'what is an image model?' }).task).toBe('chat');
  });

  it('uses an attachment when the sentence asks for text or a transcript', () => {
    const image = [{ kind: 'image', path: '/tmp/a.png' }];
    const audio = [{ kind: 'audio', path: '/tmp/a.wav' }];
    expect(resolveQvacTask({ prompt: 'what does this say', files: image }).task).toBe('ocr');
    expect(resolveQvacTask({ prompt: 'what is in this photo?', files: image }).task).toBe('chat');
    expect(resolveQvacTask({ prompt: 'transcribe this', files: audio }).task).toBe('transcribe');
    expect(resolveQvacTask({ prompt: '/translate japanese hello' })).toMatchObject({
      task: 'translate', to: 'ja', text: 'hello',
    });
  });

  it('maps /depth to stereo and lists it in the catalog', () => {
    expect(resolveQvacTask({ prompt: '/depth' }).task).toBe('stereo');
    expect(taskCatalog().some(t => t.id === 'stereo' && t.slash === '/stereo')).toBe(true);
  });

  it('maps the 0.28 modules and keeps their payload fields', () => {
    expect(resolveQvacTask({ prompt: '/pose' }).task).toBe('pose');
    expect(resolveQvacTask({ prompt: '/segment' }).task).toBe('segment');
    expect(resolveQvacTask({ prompt: '/vla' }).task).toBe('vla');
    expect(resolveQvacTask({ prompt: '/world a forest path' }).task).toBe('world');
    expect(normalizeTask('object-pose')).toBe('pose');
    expect(normalizeTask('diffusion-policy')).toBe('vla');
    const spec = resolveQvacTask({
      task: 'vla',
      prompt: '',
      payload: {
        images: [[0.1, 0.2]],
        robotState: [1, 0],
        tokens: [4],
        mask: [1],
        noise: [0.3],
        centerCrop: false,
        embodiment: 'franka_droid',
      },
    });
    expect(spec.images).toEqual([[0.1, 0.2]]);
    expect(spec.robotState).toEqual([1, 0]);
    expect(spec.centerCrop).toBe(false);
    expect(spec.embodiment).toBe('franka_droid');
    const pose = resolveQvacTask({
      task: 'pose',
      payload: { points: [0, 0, 1], pixels: [0], category: 2, cleanMode: true },
    });
    expect(pose.points).toEqual([0, 0, 1]);
    expect(pose.category).toBe(2);
    expect(taskCatalog().map(t => t.id)).toEqual(expect.arrayContaining(['pose', 'segment', 'vla', 'world']));
  });
});
