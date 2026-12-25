import { expect, it } from "vitest"
import {
  type EditorState,
  type ScrollTarget,
  scrollTargetFromState,
} from "./use-editor-sync"

it.each<{
  name: string
  prev?: EditorState
  state: EditorState
  want: ScrollTarget | null
}>([
  {
    name: "exact scroll when viewport shifts with unchanged cursor (zz/zt/zb)",
    prev: {
      trigger: "cursor",
      cursor: { line: 50 },
      scroll: { topLine: 40, bottomLine: 80, total: 200 },
    },
    state: {
      trigger: "cursor",
      cursor: { line: 50 },
      scroll: { topLine: 30, bottomLine: 70, total: 200 },
    },
    want: { line: 50, ratio: 0.5, exact: true },
  },
  {
    name: "non-exact scroll when cursor line moves normally",
    prev: {
      trigger: "cursor",
      cursor: { line: 50 },
      scroll: { topLine: 30, bottomLine: 70, total: 200 },
    },
    state: {
      trigger: "cursor",
      cursor: { line: 51 },
      scroll: { topLine: 31, bottomLine: 71, total: 200 },
    },
    want: { line: 51, ratio: 0.5, exact: false },
  },
  {
    name: "non-exact scroll on initial/post-clear cursor event",
    prev: {},
    state: {
      trigger: "cursor",
      cursor: { line: 50 },
      scroll: { topLine: 30, bottomLine: 70, total: 200 },
    },
    want: { line: 50, ratio: 0.5, exact: false },
  },
  {
    name: "exact scroll when viewport shifts with unchanged selection",
    prev: {
      trigger: "selection",
      selection: { startLine: 20, endLine: 25 },
      scroll: { topLine: 10, bottomLine: 50, total: 200 },
    },
    state: {
      trigger: "selection",
      selection: { startLine: 20, endLine: 25 },
      scroll: { topLine: 20, bottomLine: 60, total: 200 },
    },
    want: { line: 20, ratio: 0, exact: true },
  },
  {
    name: "non-exact scroll when selection changes during viewport shift",
    prev: {
      trigger: "selection",
      selection: { startLine: 20, endLine: 25 },
      scroll: { topLine: 10, bottomLine: 50, total: 200 },
    },
    state: {
      trigger: "selection",
      selection: { startLine: 20, endLine: 30 },
      scroll: { topLine: 15, bottomLine: 55, total: 200 },
    },
    want: { line: 20, ratio: 0.125, exact: false },
  },
  {
    name: "exact scroll for pure scroll trigger",
    state: {
      trigger: "scroll",
      scroll: { topLine: 40, bottomLine: 80, total: 200 },
    },
    want: { line: 40, ratio: 0, exact: true },
  },
  {
    name: "null for cleared/empty state",
    prev: { trigger: "cursor", cursor: { line: 10 } },
    state: {},
    want: null,
  },
])("derives $name", ({ prev, state, want }) => {
  expect(scrollTargetFromState(state, prev)).toEqual(want)
})
