import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ReactFlowProvider } from '@xyflow/react'
import { App } from './App'
import { CanvasErrorBoundary } from './components/CanvasErrorBoundary'
import '../shared/ui-tokens.css'
// Load the shared v2 semantic tokens first, then let the canvas theme restore
// its own dense `--space-*` and `--text-*` scale. Canvas controls were authored
// against six-pixel steps; the renderer scale uses indexed 24-pixel steps.
import './theme.css'
import './theme/brand-appearance.css'
import './styles.css'
import { applyCanvasAppearance, applyCanvasHost, initialCanvasAppearance } from './theme/canvas-theme'

const initialAppearance = initialCanvasAppearance(window.location.search)
const initialTheme = initialAppearance.theme
applyCanvasHost()
applyCanvasAppearance(initialAppearance)

const container = document.getElementById('root')
if (container) {
  createRoot(container).render(
    <StrictMode>
      {/* The provider must sit above App so descendants can use React Flow
          hooks; the instance is no longer captured from onInit. */}
      <ReactFlowProvider>
        <CanvasErrorBoundary scope="app">
          <App initialTheme={initialTheme} />
        </CanvasErrorBoundary>
      </ReactFlowProvider>
    </StrictMode>,
  )
}
