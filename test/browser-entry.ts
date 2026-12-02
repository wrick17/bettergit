// Bundled by browser.test.ts for a real Chromium page: the pieces whose behaviour depends on layout or live DOM.
import { EditorState, EditorSelection } from '@codemirror/state'
import { StrictMode, createElement, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { EditableDiff, bufferedKey, lineColumnAt, mountedEditors } from '../src/renderer/src/DiffEditor'
import { FindBar } from '../src/renderer/src/FindBar'
import { clearHighlight, revealMatch, setFindQuery, setFindScope, useFindSource, watchFind } from '../src/renderer/src/find'
import { mountEditor, typeKeys } from '../src/renderer/src/cm-editor'
import { BranchChoices } from '../src/renderer/src/BranchPicker'
import { PullFromDialog } from '../src/renderer/src/StashDialog'
import type { Branch } from '../src/main/git/ops'
import { setSyntaxThemes } from '../src/renderer/src/highlight'
import { SettingsDialog } from '../src/renderer/src/Dialogs'
import { applyAppearance } from '../src/renderer/src/appearance'
import { DiffView, setDiffLayout } from '../src/renderer/src/DiffView'
import { ChangesView } from '../src/renderer/src/ChangesView'
import { hiddenBranches, setContextLines, setHiddenBranches, setIgnoreWhitespace } from '../src/renderer/src/prefs'
import { CommitStat, inListOrder, useFilesView } from '../src/renderer/src/CommitStat'
import { useActiveFiles } from '../src/renderer/src/active-file'
import type { DiffFile } from '../src/main/git/diff'
import { App } from '../src/renderer/src/App'
import { markAllRead, notify, parseNotifications } from '../src/renderer/src/notifications'
import { UpdateStatus } from '../src/renderer/src/UpdateStatus'
import { NotificationHub } from '../src/renderer/src/NotificationHub'
import { IconButton } from '../src/renderer/src/Icons'
import { ActionMenu } from '../src/renderer/src/OverflowBar'
import { hasUnsavedStagedDrafts } from '../src/renderer/src/FileSheets'

// A diff container that registers its files with find, as DiffView does.
function FindDiff({ files }: { files: Parameters<typeof useFindSource>[1] }) {
  const ref = useRef<HTMLDivElement>(null)
  useFindSource(ref, files, () => undefined)
  return createElement('div', { ref, className: 'diff' }, 'diff')
}

// History's pairing: the commit's file list beside a code diff pane in the list's order, joined by the file at the pane's top.
function ActiveDiff({ files: patchFiles }: { files: DiffFile[] }) {
  const pane = useRef<HTMLDivElement>(null)
  const active = useActiveFiles(pane)
  const [view, setView] = useFilesView()
  const { files } = useMemo(() => inListOrder({ files: patchFiles, moves: [] }, view), [patchFiles, view])
  useEffect(active.probe, [active, files])
  return createElement('div', { style: { display: 'grid', gridTemplateColumns: '240px minmax(0, 1fr)', height: '400px' } },
    createElement('div', { className: 'commit-info' }, createElement(CommitStat, { files, view, onView: setView, hideTests: false, onHideTests: () => undefined, hiddenTests: 0, onSelect: () => undefined, activeFiles: active })),
    createElement('div', { ref: pane, className: 'diff-pane', style: { overflow: 'auto' }, onScroll: active.probe }, createElement(DiffView, { files, moves: [] })))
}

// Checkout's ref list, controlled the way BranchPicker drives it.
function Choices({ branches, query: initial }: { branches: Branch[]; query: string }) {
  const [query, setQuery] = useState(initial)
  const [active, setActive] = useState<string | null>(null)
  return createElement('div', { className: 'branch-picker', style: { width: '600px' } },
    createElement(BranchChoices, { branches, query, active, onQuery: setQuery, onActive: setActive, onPick: () => undefined, id: 'checkout', disabled: false }))
}

Object.assign(window, {
  under: { IconButton, bufferedKey, lineColumnAt, setFindQuery, setFindScope, watchFind, typeKeys, setSyntaxThemes, EditorState, EditorSelection, createElement, flushSync, createRoot, EditableDiff, FindBar, FindDiff, revealMatch, clearHighlight, mountedEditors, SettingsDialog, applyAppearance, DiffView, ChangesView, setDiffLayout, setContextLines, setIgnoreWhitespace, ActiveDiff, StrictMode, App, markAllRead, notify, parseNotifications, UpdateStatus, NotificationHub, mountEditor, Choices, hasUnsavedStagedDrafts, ActionMenu, PullFromDialog, hiddenBranches, setHiddenBranches },
})
