import assert from "node:assert/strict";
import { repeatedMeasureEdges } from "./src/score/phrase";

/** Independent reference for the original rule: enumerate all non-overlapping
 * pairs of repeated nonempty runs, including runs longer than two measures. */
function referenceEdges(fingerprints: readonly string[]): Set<number> {
  const edges = new Set<number>();
  const count = fingerprints.length;
  for (let length = 2; length <= Math.floor(count / 2); length++) {
    for (let first = 0; first + length <= count; first++) {
      for (let second = first + length; second + length <= count; second++) {
        let match = true;
        for (let offset = 0; offset < length; offset++) {
          const measure = fingerprints[first + offset];
          if (measure === "" || measure !== fingerprints[second + offset]) {
            match = false;
            break;
          }
        }
        if (match) {
          edges.add(first - 1);
          edges.add(first + length - 1);
          edges.add(second - 1);
          edges.add(second + length - 1);
        }
      }
    }
  }
  return edges;
}

function compare(fingerprints: string[]): void {
  assert.deepEqual(repeatedMeasureEdges(fingerprints), referenceEdges(fingerprints), JSON.stringify(fingerprints));
}

const cases = [
  [], ["A", "A", "A"], ["A", "A", "A", "A"], ["A", "B", "A", "B"],
  ["A", "", "A", ""], ["A", "B", "", "A", "B"], ["rest", "rest", "", "rest", "rest"],
  ["A,B", "C", "A", "B,C"], ["A", "B", "A", "B", "C", "", "A", "B", "A", "B", "C"],
  Array<string>(72).fill("same measure"),
];
cases.forEach(compare);
assert.deepEqual(repeatedMeasureEdges(["A", "A", "A"]), new Set(), "overlapping occurrences alone do not repeat");
assert.deepEqual(repeatedMeasureEdges(["A", "A", "A", "A"]), new Set([-1, 1, 3]), "exclude only the overlapping middle pair");

let exhaustive = 0;
function enumerate(prefix: string[]): void {
  compare(prefix);
  exhaustive++;
  if (prefix.length < 9) for (const next of ["", "A", "B"]) enumerate([...prefix, next]);
}
enumerate([]);

let seed = 20261201;
const random = (limit: number): number => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor(seed / 0x100000000 * limit);
};
const symbols = ["", "rest", "1:0", "2:0,3:1", "4:1", "6,7", "7:0"];
for (let i = 0; i < 300; i++) {
  const phrase = Array.from({ length: 3 + random(9) }, () => symbols[random(symbols.length)]);
  const input = Array.from({ length: 20 + random(80) }, (_, j) =>
    random(7) === 0 ? symbols[random(symbols.length)] : phrase[j % phrase.length]);
  compare(input);
}

for (const length of [1024, 4096]) {
  const edges = repeatedMeasureEdges(Array<string>(length).fill("same"));
  assert.equal(edges.size, length + 1);
  assert.ok(edges.has(-1) && edges.has(length - 1));
}
console.log(JSON.stringify({ targeted: cases.length, exhaustive, randomized: 300, longScores: [1024, 4096] }));
