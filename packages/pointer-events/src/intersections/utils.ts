import { Plane, Intersection as ThreeIntersection, Object3D, Vector3, Ray, Quaternion, Matrix4 } from 'three'
import { Intersection, IntersectionOptions } from './index.js'
import { AllowedPointerEventsType, Pointer, type AllowedPointerEvents } from '../pointer.js'
import { getVoidObject } from './intersector.js'
import { listenerNames } from '../event.js'
import { acquireBroadPhase, type BroadPhase, releaseBroadPhase } from './broad-phase.js'

export function computeIntersectionWorldPlane(
  target: Plane,
  intersection: Intersection,
  objectMatrixWorld: Matrix4,
): boolean {
  const normal = intersection.normal ?? intersection.face?.normal
  if (normal == null) {
    return false
  }
  target.setFromNormalAndCoplanarPoint(normal, intersection.localPoint)
  target.applyMatrix4(objectMatrixWorld)
  return true
}

function isPointerEventsAllowed(
  hasListener: boolean,
  pointerEvents: AllowedPointerEvents,
  pointerEventsType: AllowedPointerEventsType,
): boolean | ((pointer: Pointer) => boolean) {
  if (pointerEvents === 'none') {
    return false
  }
  if (pointerEvents === 'listener' && !hasListener) {
    return false
  }
  if (pointerEventsType === 'all') {
    return true
  }
  if (typeof pointerEventsType === 'function') {
    return ({ id, type, state }) => pointerEventsType(id, type, state)
  }
  let value: Array<string> | string
  let invert: boolean
  if ('deny' in pointerEventsType) {
    invert = true
    value = pointerEventsType.deny
  } else {
    invert = false
    value = pointerEventsType.allow
  }
  if (Array.isArray(value)) {
    return (pointer) => invertIf(value.includes(pointer.type), invert)
  }
  return (pointer) => invertIf(value === pointer.type, invert)
}

function invertIf(toInvert: boolean, ifIsTrue: boolean): boolean {
  return ifIsTrue ? !toInvert : toInvert
}

export function intersectPointerEventTargets(
  type: 'wheel' | 'pointer',
  object: Object3D,
  pointers: Array<Pointer>,
  parentHasListener: boolean = false,
  parentPointerEvents?: AllowedPointerEvents,
  parentPointerEventsType?: AllowedPointerEventsType,
  parentPointerEventsOrder?: number,
  broadPhase?: BroadPhase,
): void {
  const hasOwnListener = hasObjectListeners(type, object)
  if (!object.visible && !hasOwnListener && object.pointerEvents !== 'auto') {
    return
  }
  const hasListener = parentHasListener || hasOwnListener
  const pointerEvents = object.pointerEvents ?? parentPointerEvents
  const pointerEventsOrDefault = pointerEvents ?? object.defaultPointerEvents ?? 'listener'
  const pointerEventsType = object.pointerEventsType ?? parentPointerEventsType ?? 'all'
  const pointerEventsOrder = object.pointerEventsOrder ?? parentPointerEventsOrder ?? 0

  const isAllowed = isPointerEventsAllowed(hasListener, pointerEventsOrDefault, pointerEventsType)
  if (isAllowed !== false) {
    const length = pointers.length
    for (let i = 0; i < length; i++) {
      const pointer = pointers[i]
      if (broadPhase?.misses(i, object) === true || (isAllowed !== true && !isAllowed(pointer))) {
        continue
      }
      filterAndInteresct(pointer, object, pointerEventsOrDefault, pointerEventsType, pointerEventsOrder)
    }
  }

  if (object.children.length === 0 || object.intersectChildren === false) {
    return
  }

  const descendants = object.interactableDescendants ?? object.children
  const descendantsLength = descendants.length
  const descendantsBroadPhase =
    object.interactableDescendants == null ? undefined : acquireBroadPhase(object, pointers, descendantsLength)
  try {
    for (let i = 0; i < descendantsLength; i++) {
      const descendant = descendants[i]
      if (
        descendantsBroadPhase != null &&
        (descendant.children.length === 0 || descendant.intersectChildren === false) &&
        descendantsBroadPhase.missesAll(descendant)
      ) {
        continue
      }
      intersectPointerEventTargets(
        type,
        descendant,
        pointers,
        hasListener,
        pointerEvents,
        pointerEventsType,
        pointerEventsOrder,
        descendantsBroadPhase,
      )
    }
  } finally {
    if (descendantsBroadPhase != null) {
      releaseBroadPhase()
    }
  }
}

function hasObjectListeners(type: 'wheel' | 'pointer', object: Object3D): boolean {
  if (object.ancestorsHaveListeners) {
    return true
  }
  if (type === 'pointer' && object.ancestorsHavePointerListeners) {
    return true
  }
  if (type === 'wheel' && object.ancestorsHaveWheelListeners) {
    return true
  }
  if (object.__r3f != null && object.__r3f?.eventCount > 0) {
    if (type === 'wheel' && object.__r3f['handlers']['onWheel'] != null) {
      return true
    }
    if (type === 'pointer') {
      for (const key in object.__r3f['handlers']) {
        if (key != 'onWheel') {
          return true
        }
      }
    }
  }
  if (object._listeners == null) {
    return false
  }

  if (type === 'wheel') {
    const wheelListeners = object._listeners.wheel
    return wheelListeners != null && wheelListeners.length > 0
  }

  //no `Object.entries`: this runs for every object on every pointer move
  for (const key in object._listeners) {
    if (key === 'wheel' || !listenerNames.includes(key)) {
      continue
    }
    const listeners = object._listeners[key]
    if (listeners != null && listeners.length > 0) {
      return true
    }
  }
  return false
}

function filterAndInteresct(
  { intersector, options }: Pointer,
  object: Object3D,
  pointerEvents: AllowedPointerEvents,
  pointerEventsType: AllowedPointerEventsType,
  pointerEventsOrder: number,
) {
  if (options.filter?.(object, pointerEvents, pointerEventsType, pointerEventsOrder) === false) {
    return
  }
  intersector.executeIntersection(object, pointerEventsOrder)
}

/**
 * Picks the intersection a ray acts on.
 * @param pointerEventsOrders the order of each intersection
 * @param options the options of the pointer, the same object for as long as the pointer exists
 * @returns an index into `intersections`, or undefined when the filter leaves none
 */
export type IntersectionSelector = (
  intersections: ReadonlyArray<ThreeIntersection>,
  pointerEventsOrders: ReadonlyArray<number | undefined>,
  filter: ((intersection: ThreeIntersection) => boolean) | undefined,
  options: IntersectionOptions | undefined,
) => number | undefined

let intersectionSelector: IntersectionSelector | undefined

/**
 * Replaces how every ray without a `customSort` picks among everything it hits. Unlike `customSort`, which only sees
 * two intersections at a time, the selector sees all of them. Touch (sphere) pointers keep picking the nearest.
 */
export function setIntersectionSelector(selector: IntersectionSelector | undefined): void {
  intersectionSelector = selector
}

/**
 * @returns undefined if `i1` is the dominant intersection
 * @param i2DistanceOffset modifies i2 and adds the i2DistanceOffset to the current distance
 */
export function getDominantIntersectionIndex<T extends ThreeIntersection>(
  intersections: Array<T>,
  pointerEventsOrders: Array<number | undefined> | undefined,
  options?: IntersectionOptions,
  filter?: (intersection: ThreeIntersection) => boolean,
): number | undefined {
  if (intersectionSelector != null && pointerEventsOrders != null && options?.customSort == null) {
    return intersectionSelector(intersections, pointerEventsOrders, filter, options)
  }
  const compare = options?.customSort ?? defaultSort
  let intersection: T | undefined = undefined
  let pointerEventsOrder: number | undefined = undefined
  let index: number | undefined = undefined
  const length = intersections.length
  for (let i = 0; i < length; i++) {
    const newIntersection = intersections[i]
    if (filter?.(newIntersection) === false) {
      continue
    }
    const newPointerEventsOrder = pointerEventsOrders?.[i]
    if (intersection == null || compare(newIntersection, newPointerEventsOrder, intersection, pointerEventsOrder) < 0) {
      index = i
      intersection = newIntersection
      pointerEventsOrder = newPointerEventsOrder
    }
  }
  return index
}

/**
 * @returns a negative number if i1 should be sorted before i2
 */
function defaultSort(
  i1: ThreeIntersection,
  pointerEventsOrder1: number = 0,
  i2: ThreeIntersection,
  pointerEventsOrder2: number = 0,
): number {
  if (pointerEventsOrder1 != pointerEventsOrder2) {
    //inverted order because order is sorted highest first
    return pointerEventsOrder2 - pointerEventsOrder1
  }
  //i1 - i2 because negative values mean the sorting i1 before i2 is correct
  return i1.distance - i2.distance
}

const VoidObjectDistance = 10000000

export function voidObjectIntersectionFromRay(
  scene: Object3D,
  ray: Ray,
  getDetails: (pointer: Vector3, distanceOnRay: number) => Intersection['details'],
  pointerPosition: Vector3,
  pointerQuaternion: Quaternion,
  addToDistance: number = 0,
): Intersection {
  const point = ray.direction.clone().multiplyScalar(VoidObjectDistance)
  const distanceOnRay = VoidObjectDistance
  return {
    distance: distanceOnRay + addToDistance,
    object: getVoidObject(scene),
    point,
    normal: ray.origin.clone().sub(point).normalize(),
    details: getDetails(point, distanceOnRay),
    pointerPosition,
    pointerQuaternion,
    pointOnFace: point,
    localPoint: point,
  }
}

export function pushTimes<T>(target: Array<T>, value: T, times: number): void {
  while (times > 0) {
    target.push(value)
    --times
  }
}
