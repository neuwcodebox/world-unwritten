import test from 'node:test';
import assert from 'node:assert/strict';
import { tableAt } from '../web/views.js';

test('pipe tables support alignment, cell escapes, missing cells and blank-line termination', () => {
  const raw = String.raw`| 관측 | 높이 | 출처 |
|:---|:---:|---:|
| 연안 \| 전역 | **80cm** | [관측표](world://records/gauge) |
| 다음 |
| 더 | 긴 | 열 | 무시 |

다음 문단`;
  assert.deepEqual(tableAt(raw.split('\n'), 0), {
    headers: ['관측', '높이', '출처'],
    alignment: ['left', 'center', 'right'],
    rows: [
      ['연안 | 전역', '**80cm**', '[관측표](world://records/gauge)'],
      ['다음', '', ''],
      ['더', '긴', '열'],
    ],
    next: 5,
  });
});

test('the delimiter must match the header and another block ends the table', () => {
  assert.equal(tableAt(['a | b', '---', 'one'], 0), null);
  assert.equal(tableAt(['a | b', '--- | noise', 'one'], 0), null);
  assert.deepEqual(tableAt(['a | b', '--- | ---', 'one', '## New heading'], 0), {
    headers: ['a', 'b'],
    alignment: ['left', 'left'],
    rows: [['one', '']],
    next: 3,
  });
  assert.deepEqual(tableAt(['| Only column |', '| --- |', '| value |'], 0)?.rows, [['value']]);
});
