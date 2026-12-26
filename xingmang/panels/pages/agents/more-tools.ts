// 更多工具的名字和图标，图标都用各家自己的。先后就是页面上的先后。
import cursorIcon from '../../assets/agents/tools/cursor.svg'
import kimiIcon from '../../assets/agents/tools/kimi.svg'
import qwenIcon from '../../assets/agents/tools/qwen.svg'
import copilotIcon from '../../assets/agents/tools/copilot.svg'
import traeIcon from '../../assets/agents/tools/trae.svg'
import minimaxIcon from '../../assets/agents/tools/minimax.png'
import qoderIcon from '../../assets/agents/tools/qoder.svg'
import codebuddyIcon from '../../assets/agents/tools/codebuddy.svg'
import mimoIcon from '../../assets/agents/tools/mimo.svg'
import zcodeIcon from '../../assets/agents/tools/zcode.png'
import clineIcon from '../../assets/agents/tools/cline.svg'
import kiroIcon from '../../assets/agents/tools/kiro.svg'
import devinIcon from '../../assets/agents/tools/devin.svg'
import droidIcon from '../../assets/agents/tools/droid.svg'
import vibeIcon from '../../assets/agents/tools/vibe.png'
import ampIcon from '../../assets/agents/tools/amp.svg'
import gooseIcon from '../../assets/agents/tools/goose.svg'
import aiderIcon from '../../assets/agents/tools/aider.svg'
import kiloIcon from '../../assets/agents/tools/kilo.svg'
import crushIcon from '../../assets/agents/tools/crush.png'
import contIcon from '../../assets/agents/tools/cont.png'
import augIcon from '../../assets/agents/tools/aug.png'
import rovoIcon from '../../assets/agents/tools/rovo.png'
import openclawIcon from '../../assets/agents/tools/openclaw.svg'
import hermesIcon from '../../assets/agents/tools/hermes.svg'
import museIcon from '../../assets/agents/tools/muse.png'
import piIcon from '../../assets/agents/tools/pi.svg'
import ompIcon from '../../assets/agents/tools/omp.svg'
import commandIcon from '../../assets/agents/tools/command.svg'
import codebuffIcon from '../../assets/agents/tools/codebuff.png'
import freebuffIcon from '../../assets/agents/tools/freebuff.png'
import openclaudeIcon from '../../assets/agents/tools/openclaude.png'
import primeIcon from '../../assets/agents/tools/prime.png'
import reasonixIcon from '../../assets/agents/tools/reasonix.png'
import jcodeIcon from '../../assets/agents/tools/jcode.png'
import anteIcon from '../../assets/agents/tools/ante.png'

export const moreToolCatalog = {
  cursor: { name: 'Cursor', iconUrl: cursorIcon },
  kimi: { name: 'Kimi', iconUrl: kimiIcon },
  'qwen-code': { name: 'Qwen Code', iconUrl: qwenIcon },
  'github-copilot': { name: 'GitHub Copilot', iconUrl: copilotIcon },
  trae: { name: 'Trae', iconUrl: traeIcon },
  'minimax-code': { name: 'MiniMax Code', iconUrl: minimaxIcon },
  'qoder-cli': { name: 'Qoder CLI', iconUrl: qoderIcon },
  codebuddy: { name: 'CodeBuddy', iconUrl: codebuddyIcon },
  'mimo-code': { name: 'MiMo Code', iconUrl: mimoIcon },
  zcode: { name: 'ZCode', iconUrl: zcodeIcon },
  cline: { name: 'Cline', iconUrl: clineIcon },
  kiro: { name: 'Kiro', iconUrl: kiroIcon },
  devin: { name: 'Devin', iconUrl: devinIcon },
  droid: { name: 'Droid', iconUrl: droidIcon },
  'mistral-vibe': { name: 'Mistral Vibe', iconUrl: vibeIcon },
  amp: { name: 'Amp', iconUrl: ampIcon },
  goose: { name: 'Goose', iconUrl: gooseIcon },
  aider: { name: 'Aider', iconUrl: aiderIcon },
  'kilo-code': { name: 'Kilo Code', iconUrl: kiloIcon },
  crush: { name: 'Crush', iconUrl: crushIcon },
  continue: { name: 'Continue', iconUrl: contIcon },
  auggie: { name: 'Auggie', iconUrl: augIcon },
  'rovo-dev': { name: 'Rovo Dev', iconUrl: rovoIcon },
  openclaw: { name: 'OpenClaw', iconUrl: openclawIcon },
  hermes: { name: 'Hermes', iconUrl: hermesIcon },
  muse: { name: 'Muse', iconUrl: museIcon },
  pi: { name: 'Pi', iconUrl: piIcon },
  omp: { name: 'OMP', iconUrl: ompIcon },
  'command-code': { name: 'Command Code', iconUrl: commandIcon },
  codebuff: { name: 'Codebuff', iconUrl: codebuffIcon },
  freebuff: { name: 'Freebuff', iconUrl: freebuffIcon },
  openclaude: { name: 'OpenClaude', iconUrl: openclaudeIcon },
  'prime-agent': { name: 'Prime Agent', iconUrl: primeIcon },
  reasonix: { name: 'Reasonix', iconUrl: reasonixIcon },
  jcode: { name: 'Jcode', iconUrl: jcodeIcon },
  ante: { name: 'Ante', iconUrl: anteIcon },
} as const
