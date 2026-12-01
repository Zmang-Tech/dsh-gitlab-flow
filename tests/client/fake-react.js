'use strict'

/**
 * Minimal React stand-in for the scratch harness: createElement returns plain
 * objects, hooks are harmless stubs, and useState values can be seeded by call
 * order so the panel can be rendered for each of its states.
 */

let hookIndex = 0
let seededValues = []

function resetHooks(values) {
  seededValues = Array.isArray(values) ? values.slice() : []
  hookIndex = 0
}

function createElement(type, props, ...children) {
  const elementProps = Object.assign({}, props === null || props === undefined ? {} : props)
  if (children.length === 1) elementProps.children = children[0]
  else if (children.length > 1) elementProps.children = children
  return {
    type: type,
    key: elementProps.key === undefined ? null : elementProps.key,
    props: elementProps,
  }
}

function useState(initial) {
  const index = hookIndex
  hookIndex += 1
  if (index < seededValues.length) return [seededValues[index], function () {}]
  const value = typeof initial === 'function' ? initial() : initial
  return [value, function () {}]
}

function useRef(initial) {
  return { current: initial }
}

function useEffect() {}

function useMemo(factory) {
  return factory()
}

function useCallback(callback) {
  return callback
}

module.exports = {
  createElement: createElement,
  useState: useState,
  useRef: useRef,
  useEffect: useEffect,
  useMemo: useMemo,
  useCallback: useCallback,
  version: '18.2.0-fake',
  __resetHooks: resetHooks,
}
