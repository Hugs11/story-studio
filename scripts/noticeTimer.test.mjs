import test from 'node:test';
import assert from 'node:assert/strict';
import { createNoticeTimer, NOTICE_DEFAULT_MS } from '../src/components/common/noticeTimer.js';

function clock() {
  const pending = new Map();
  let time = 0;
  let id = 0;
  let expirations = 0;
  const timer = createNoticeTimer({
    durationMs: NOTICE_DEFAULT_MS,
    onExpire: () => expirations++,
    now: () => time,
    setTimer: (callback, delay) => {
      pending.set(++id, { deadline: time + delay, callback });
      return id;
    },
    clearTimer: key => pending.delete(key),
  });
  return {
    timer,
    advance(ms) {
      time += ms;
      for (const [key, { deadline, callback }] of pending) {
        if (deadline <= time) {
          pending.delete(key);
          callback();
        }
      }
    },
    expired: () => expirations,
  };
}

test('un avis expire après exactement six secondes visibles', () => {
  const { timer, advance, expired } = clock();
  timer.start();
  advance(5999);
  assert.equal(expired(), 0);
  advance(1);
  assert.equal(expired(), 1);
});

test('le survol conserve le temps écoulé avant la pause', () => {
  const { timer, advance, expired } = clock();
  timer.start();
  advance(2000);
  timer.pause('hover');
  advance(10000);
  assert.equal(expired(), 0);
  timer.resume('hover');
  advance(3999);
  assert.equal(expired(), 0);
  advance(1);
  assert.equal(expired(), 1);
});

test('une modale et le focus suspendent le compte indépendamment', () => {
  const { timer, advance, expired } = clock();
  timer.pause('modal');
  timer.start();
  timer.pause('focus');
  timer.resume('modal');
  advance(10000);
  assert.equal(expired(), 0);
  timer.resume('focus');
  advance(6000);
  assert.equal(expired(), 1);
});

test('relancer renouvelle la durée complète tout en conservant les pauses', () => {
  const { timer, advance, expired } = clock();
  timer.start();
  advance(4000);
  timer.restart();
  advance(2000);
  timer.pause('window');
  timer.restart();
  advance(10000);
  assert.equal(expired(), 0);
  timer.resume('window');
  advance(5999);
  assert.equal(expired(), 0);
  advance(1);
  assert.equal(expired(), 1);
});

test('détruire le minuteur annule l’expiration et empêche toute reprise', () => {
  const { timer, advance, expired } = clock();
  timer.start();
  timer.dispose();
  timer.start();
  timer.restart();
  timer.resume('window');
  advance(10000);
  assert.equal(expired(), 0);
});
