import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/tokens.css'
import './styles/components.css'
import './styles/shell.css'
import './styles/contrast.css'
import './motion-lab.css'
import { MotionLab } from './motion-lab'

const query = new URLSearchParams(location.search)
document.documentElement.dataset.theme = query.get('theme') === 'dark' ? 'dark' : 'light'
document.documentElement.style.colorScheme = document.documentElement.dataset.theme
document.documentElement.dataset.os = query.get('os') === 'mac' ? 'mac' : 'win'
document.documentElement.dataset.motionFeel = query.get('feel') || 'apple'

const root = document.getElementById('root')
if (root) {
  createRoot(root).render(
    <StrictMode>
      <MotionLab />
    </StrictMode>,
  )
}
