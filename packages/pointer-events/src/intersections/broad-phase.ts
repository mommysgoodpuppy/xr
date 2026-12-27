import { Matrix4, Object3D, Ray, Sphere, Vector3 } from 'three'
import type { Pointer } from '../pointer.js'

const localMatrixHelper = new Matrix4()
const xHelper = new Vector3()
const yHelper = new Vector3()
const zHelper = new Vector3()

/**
 * Tests the interactable descendants of one object against every pointer in that object's local space, where their
 * bounds (`raycastBounds`, `spherecastBounds`) already are. Without it each cast transforms its own bounds to world
 * space first, which for a UI of hundreds of components and several pointers is most of the time of a pointer move.
 */
export class BroadPhase {
  private length = 0
  /** Per pointer: undefined can not be decided here. */
  private readonly shapes: Array<Ray | Sphere | undefined> = []
  private readonly rays: Array<Ray> = []
  private readonly spheres: Array<Sphere> = []

  /**
   * @returns false if the object's transformation is not a rotation, translation, and uniform scale, for which
   * distances would not compare the same in world and local space
   */
  prepare(object: Object3D, pointers: Array<Pointer>): boolean {
    object.updateWorldMatrix(true, false)
    // Not `matrixWorld`: uikit components bake the size of their panel into it.
    localMatrixHelper.copy(object.matrix)
    if (object.parent != null) {
      localMatrixHelper.premultiply(object.parent.matrixWorld)
    }
    localMatrixHelper.extractBasis(xHelper, yHelper, zHelper)
    const scaleSquared = xHelper.lengthSq()
    const tolerance = scaleSquared * 1e-5
    if (
      !(scaleSquared > 1e-12) ||
      Math.abs(yHelper.lengthSq() - scaleSquared) > tolerance ||
      Math.abs(zHelper.lengthSq() - scaleSquared) > tolerance ||
      Math.abs(xHelper.dot(yHelper)) > tolerance ||
      Math.abs(xHelper.dot(zHelper)) > tolerance ||
      Math.abs(yHelper.dot(zHelper)) > tolerance
    ) {
      return false
    }
    localMatrixHelper.invert()
    this.length = pointers.length
    for (let i = 0; i < this.length; i++) {
      const shape = pointers[i].intersector.getCastShape?.()
      if (shape == null) {
        this.shapes[i] = undefined
      } else if (shape instanceof Ray) {
        this.shapes[i] = (this.rays[i] ??= new Ray()).copy(shape).applyMatrix4(localMatrixHelper)
      } else {
        this.shapes[i] = (this.spheres[i] ??= new Sphere()).copy(shape).applyMatrix4(localMatrixHelper)
      }
    }
    return true
  }

  misses(pointerIndex: number, object: Object3D): boolean {
    const shape = this.shapes[pointerIndex]
    if (shape == null) {
      return false
    }
    const isRay = shape instanceof Ray
    const bounds = isRay ? object.raycastBounds : object.spherecastBounds
    if (bounds == null || !(bounds.radius >= 0)) {
      return false
    }
    // A little larger, so rounding never drops what the object's own test would still hit.
    if (isRay) {
      const radius = bounds.radius * 1.0001 + 1e-6
      return shape.distanceSqToPoint(bounds.center) > radius * radius
    }
    const radius = (bounds.radius + shape.radius) * 1.0001 + 1e-6
    return shape.center.distanceToSquared(bounds.center) > radius * radius
  }

  missesAll(object: Object3D): boolean {
    for (let i = 0; i < this.length; i++) {
      if (!this.misses(i, object)) {
        return false
      }
    }
    return true
  }
}

/** One per nesting level of objects with interactable descendants. */
const pool: Array<BroadPhase> = []
let depth = 0

/** Pair every returned broad phase with one `releaseBroadPhase`. */
export function acquireBroadPhase(
  object: Object3D,
  pointers: Array<Pointer>,
  descendantsLength: number,
): BroadPhase | undefined {
  if (descendantsLength === 0) {
    return undefined
  }
  const broadPhase = (pool[depth] ??= new BroadPhase())
  if (!broadPhase.prepare(object, pointers)) {
    return undefined
  }
  depth++
  return broadPhase
}

export function releaseBroadPhase(): void {
  depth--
}
