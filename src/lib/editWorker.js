// Runs in its own thread, so the website keeps answering while a photo is edited.
import { parentPort, workerData } from 'node:worker_threads';
import { grader } from './grade.js';
import { healSpots, retoucher } from './retouch.js';

const { buffer, width, height, channels, edit, mask, small } = workerData;
const pixels = new Uint8ClampedArray(buffer);
healSpots(pixels, channels, width, height, edit.spots);
const retouch = mask && retoucher(edit, mask, small, width, height);
const grade = grader(edit);
for (let y = 0; y < height; y += 64) {
  const end = Math.min(height, y + 64);
  if (retouch) retouch(pixels, channels, y, end);
  grade(pixels, channels, y * width, end * width);
}
parentPort.postMessage(buffer, [buffer]);
