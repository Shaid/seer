import { describe, expect, it } from 'vitest';
import {
  ctrBoneLocalMatrix,
  ctrPlainInheritanceScales,
  eulerToQuaternion,
  mat4Invert,
  matApply,
  matIdentity,
  matMul,
  matRotX,
  matRotY,
  matRotZ,
  matScale,
  matToQuaternion,
  matTranslate,
} from '../mat4-ctr.js';

type Vec3 = [number, number, number];

describe('mat4-ctr', () => {
  it('matIdentity leaves a point unchanged under matApply', () => {
    expect(matApply(matIdentity(), [1, 2, 3])).toEqual([1, 2, 3]);
  });

  it('matTranslate offsets a point', () => {
    expect(matApply(matTranslate([1, 2, 3]), [0, 0, 0])).toEqual([1, 2, 3]);
  });

  it('matScale scales a point', () => {
    expect(matApply(matScale([2, 3, 4]), [1, 1, 1])).toEqual([2, 3, 4]);
  });

  // The rotation helpers are right-handed with positive angles, and a bone's local rotation is Rz * Ry * Rx (X applied
  // first). Evidence: the inverse world matrix every CGFX / BCH bone stores; `parentWorld * local` built this way inverts it
  // to float precision (Fire Emblem Awakening CGFX 4,740 bones, median 4.4e-8; Fates BCH 23,522, 1.0e-4; Echoes BCH 13,403,
  // 1.3e-4; Bravely Default CGFX 24,195, 3.2e-8), where the old helpers (X and Y angles negated) gave 0.02-0.28.
  it('a 90° X rotation maps +Y to +Z (right-handed)', () => {
    const [x, y, z] = matApply(matRotX(Math.PI / 2), [0, 1, 0]);
    expect(x).toBeCloseTo(0, 10);
    expect(y).toBeCloseTo(0, 10);
    expect(z).toBeCloseTo(1, 10);
  });

  it('a 90° Y rotation maps +Z to +X, a 90° Z rotation maps +X to +Y', () => {
    const a = matApply(matRotY(Math.PI / 2), [0, 0, 1]);
    [1, 0, 0].forEach((v, i) => expect(a[i]).toBeCloseTo(v, 10));
    const b = matApply(matRotZ(Math.PI / 2), [1, 0, 0]);
    [0, 1, 0].forEach((v, i) => expect(b[i]).toBeCloseTo(v, 10));
  });

  it('matMul(a, b) applies a first: matMul(translate, scale) scales the translated point', () => {
    expect(matApply(matMul(matTranslate([1, 0, 0]), matScale([2, 2, 2])), [0, 0, 0])).toEqual([2, 0, 0]);
  });

  it('eulerToQuaternion is Rz * Ry * Rx (X applied first): (90°, 90°, 0) takes +Y to +X', () => {
    const [qx, qy, qz, qw] = eulerToQuaternion(Math.PI / 2, Math.PI / 2, 0);
    // v' = v + 2w (q x v) + 2 q x (q x v). Rx(90) takes +Y to +Z, then Ry(90) takes +Z to +X.
    const cross = (a: number[], b: number[]): number[] => [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
    const q = [qx, qy, qz];
    const v = [0, 1, 0];
    const t = cross(q, v).map((x) => 2 * x);
    const r = v.map((x, i) => x + qw * t[i]! + cross(q, t)[i]!);
    [1, 0, 0].forEach((x, i) => expect(r[i]).toBeCloseTo(x, 10));
  });

  it('ctrBoneLocalMatrix: T * R * S, and T * Sp^-1 * R * S under a compensated parent scale', () => {
    const b = { scale: [2, 2, 2] as Vec3, rotation: [0, 0, Math.PI / 2] as Vec3, translation: [5, 0, 0] as Vec3 };
    const p = matApply(ctrBoneLocalMatrix(b), [1, 0, 0]);
    [5, 2, 0].forEach((v, i) => expect(p[i]).toBeCloseTo(v, 10));
    const q = matApply(ctrBoneLocalMatrix(b, [4, 4, 4]), [1, 0, 0]);
    [5, 0.5, 0].forEach((v, i) => expect(q[i]).toBeCloseTo(v, 10));
  });

  it('ctrPlainInheritanceScales divides a compensated bone by its parent scale', () => {
    const r: Vec3 = [0, 0, 0];
    const bones = [
      { parentId: -1, scale: [4, 4, 4] as Vec3, rotation: r, translation: r },
      { parentId: 0, scale: [2, 2, 2] as Vec3, rotation: r, translation: r, segmentScaleCompensate: true },
      { parentId: 0, scale: [2, 2, 2] as Vec3, rotation: r, translation: r },
    ];
    expect(ctrPlainInheritanceScales(bones)).toEqual([[4, 4, 4], [0.5, 0.5, 0.5], [2, 2, 2]]);
  });

  it('matMul with identity is a no-op', () => {
    const m = matTranslate([5, 6, 7]);
    expect(matMul(m, matIdentity())).toEqual(m);
    expect(matMul(matIdentity(), m)).toEqual(m);
  });

  it('matToQuaternion of the identity matrix is [0,0,0,1]', () => {
    const q = matToQuaternion(matIdentity());
    expect(q[0]).toBeCloseTo(0, 10);
    expect(q[1]).toBeCloseTo(0, 10);
    expect(q[2]).toBeCloseTo(0, 10);
    expect(q[3]).toBeCloseTo(1, 10);
  });

  it('eulerToQuaternion(0,0,0) is the identity quaternion', () => {
    expect(eulerToQuaternion(0, 0, 0)).toEqual([0, 0, 0, 1]);
  });

  it('mat4Invert(identity) is identity', () => {
    expect(mat4Invert(matIdentity())).toEqual(matIdentity());
  });

  it('mat4Invert round-trips a translation', () => {
    const m = matTranslate([3, -4, 5]);
    const inv = mat4Invert(m);
    const roundTrip = matMul(m, inv);
    for (let i = 0; i < 16; i++) expect(roundTrip[i]).toBeCloseTo(matIdentity()[i]!, 8);
  });

  it('mat4Invert falls back to identity for a singular matrix', () => {
    const singular = new Array(16).fill(0);
    expect(mat4Invert(singular)).toEqual(matIdentity());
  });
});
