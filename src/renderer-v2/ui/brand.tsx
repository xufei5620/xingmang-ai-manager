import { useSyncExternalStore } from 'react';
import { BriefcaseBusiness, CircleHelp, type LucideIcon } from 'lucide-react';
import { AntigravityIcon, ChatGLMIcon, ClaudeIcon, DeepSeekIcon, GeminiIcon, GrokIcon, JimengIcon, MiniMaxIcon, MoonshotIcon, OpenAIIcon, QwenIcon, ZhipuIcon } from './vendor-icons';
import nodeSvg from 'simple-icons/icons/nodedotjs.svg?raw';
import npmSvg from 'simple-icons/icons/npm.svg?raw';
import pythonSvg from 'simple-icons/icons/python.svg?raw';
import gitSvg from 'simple-icons/icons/git.svg?raw';
import stripeSvg from 'simple-icons/icons/stripe.svg?raw';
import alipaySvg from 'simple-icons/icons/alipay.svg?raw';
import wechatSvg from 'simple-icons/icons/wechat.svg?raw';
import microLight from '../../../assets/brand/v3/micro32-standard.svg';
import microDark from '../../../assets/brand/v3/micro32-dark.svg';
import symbolLight from '../../../assets/brand/v3/symbol-standard.svg';
import symbolDark from '../../../assets/brand/v3/symbol-dark.svg';
import horizontalLight from '../../../assets/brand/v3/horizontal-standard.svg';
import horizontalDark from '../../../assets/brand/v3/horizontal-dark.svg';
import wordmarkLight from '../../../assets/brand/v3/wordmark-navy.svg';
import wordmarkDark from '../../../assets/brand/v3/wordmark-dark.svg';
import { tools } from '../registry/tools';
import { antigravityTools, clientConnections } from '../registry/clients';
import type { PluginIconSource } from '../registry/plugin-icons';
import { useUiText, type BaseProps } from './shared';
import type { CSSProperties } from 'react';

export type ToolId = string;
const brandComponents = { Claude: ClaudeIcon, OpenAI: OpenAIIcon, Gemini: GeminiIcon, Grok: GrokIcon, DeepSeek: DeepSeekIcon, Qwen: QwenIcon, ChatGLM: ChatGLMIcon, Moonshot: MoonshotIcon, MiniMax: MiniMaxIcon, Zhipu: ZhipuIcon, Jimeng: JimengIcon } as const;
// 首页、设置和支付同步用到的七枚标。只从包内静态 SVG 取 path，不插入原文，
// 也不和插件目录共用 simple-icons 总入口（会把插件标一起拉进首屏）。
function environmentIcon(svg: string, title: string, hex: string) {
  const path = /<path d="([^"]+)"/.exec(svg)?.[1];
  if (!path) throw new Error(`缺少 ${title} 图标路径`);
  return { title, hex, path };
}
const environmentBrands = {
  node: environmentIcon(nodeSvg, 'Node.js', '5FA04E'),
  npm: environmentIcon(npmSvg, 'npm', 'CB3837'),
  python: environmentIcon(pythonSvg, 'Python', '3776AB'),
  git: environmentIcon(gitSvg, 'Git', 'F03C2E'),
  stripe: environmentIcon(stripeSvg, 'Stripe', '635BFF'),
  alipay: environmentIcon(alipaySvg, 'Alipay', '1677FF'),
  wechat: environmentIcon(wechatSvg, 'WeChat', '07C160'),
} as const;
// 跟聊天模型菜单的分节（features/chat/state.ts 的 vendorPatterns）认同一批前缀：菜单把 sora、veo、qwq 这些归到哪家，
// 按钮、菜单每一行和回复头像就画哪家的标。
function modelBrand(model: string) { return /^claude/i.test(model) ? 'Claude' : /^(gpt|o\d|chatgpt|codex|dall-e|sora)/i.test(model) ? 'OpenAI' : /^(gemini|imagen|veo|nano-banana)/i.test(model) ? 'Gemini' : /^grok/i.test(model) ? 'Grok' : /^deepseek/i.test(model) ? 'DeepSeek' : /^(qwen|qwq|qvq)/i.test(model) ? 'Qwen' : /^(chatglm|glm)/i.test(model) ? 'ChatGLM' : /^(kimi|moonshot)/i.test(model) ? 'Moonshot' : /^(minimax|abab|hailuo)/i.test(model) ? 'MiniMax' : /^(zhipu|智谱|cogview)/i.test(model) ? 'Zhipu' : /^jimeng/i.test(model) ? 'Jimeng' : ''; }
// unknown='blank'：认不出是哪家时留一块同样大的空白（模型菜单里一行一个标，名字照样对齐），不画问号，也不拿别家的标顶替。
export function BrandIcon({ tool, model, size = 24, variant = 'inline', unknown = 'help', testId }: BaseProps & { tool?: ToolId; model?: string; size?: number; variant?: 'tile' | 'inline' | 'xs'; unknown?: 'help' | 'blank' }) {
  const t = useUiText();
  const definition = tools.find(item => item.id === tool || item.name === tool) ?? clientConnections.find(item => item.id === tool || item.name === tool) ?? antigravityTools.find(item => item.id === tool || item.name === tool);
  const key = definition?.brandIcon ?? modelBrand(model ?? tool ?? '');
  const Icon = key === 'WorkBuddy' ? BriefcaseBusiness : key === 'Antigravity' ? AntigravityIcon : brandComponents[key as keyof typeof brandComponents];
  const environment = environmentBrands[tool as keyof typeof environmentBrands];
  const imageSize = variant === 'tile' ? Math.round(size * .6) : size;
  return <span className={'xm-brand xm-brand-' + variant} style={{ width: size, height: size }} data-testid={testId}>
    {Icon ? <Icon size={imageSize} role="img" aria-label={definition?.vendor ?? model ?? tool ?? ''} /> : environment ? <svg viewBox="0 0 24 24" width={imageSize} height={imageSize} role="img" aria-label={environment.title} fill={'#' + environment.hex}><path d={environment.path} /></svg> : unknown === 'blank' ? null : <CircleHelp size={imageSize} aria-label={t('unknownTool')} />}
  </span>;
}
// 深色界面里本身是黑色的品牌标（GitHub、Vercel）换成白色，不然看不见；别的照品牌色原样画。
function brandDarkFill(hex: string) {
  const channel = (offset: number) => { const value = parseInt(hex.slice(offset, offset + 2), 16) / 255; return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4; };
  return .2126 * channel(0) + .7152 * channel(2) + .0722 * channel(4) < .08 ? '#ffffff' : '#' + hex;
}
/**
 * 「插件」页一行左边那个图标（扩展合并方案三、4 节）：目录自带的图片放在白底小方块上（深色界面也看得清，带深色版的换成深色版、
 * 底色跟着换深）；图标包里的品牌标照品牌色画；都没有的用表示用途的图标，再没有用 fallback。全是随包带的，不联网。
 */
export function PluginIcon({ source, fallback: Fallback, size = 38, testId }: BaseProps & { source: PluginIconSource | null; fallback: LucideIcon; size?: number }) {
  // 侧栏清单里那种 20 上下的小图标不画底板，图形要撑满；卡片上的留出底板的边。
  const small = size <= 24;
  const inner = Math.round(size * (small ? .8 : .55));
  if (source?.type === 'image') return <span className={'xm-plugin-icon is-image' + (source.dark ? ' has-dark' : '')} style={{ width: size, height: size }} data-testid={testId} aria-hidden="true">
    <img className="xm-plugin-icon-light" src={source.light} alt="" draggable={false} />{source.dark && <img className="xm-plugin-icon-dark" src={source.dark} alt="" draggable={false} />}
  </span>;
  if (source?.type === 'brand') return <span className="xm-plugin-icon is-brand" style={{ width: size, height: size, '--plugin-brand': '#' + source.icon.hex, '--plugin-brand-dark': brandDarkFill(source.icon.hex) } as CSSProperties} data-testid={testId} aria-hidden="true">
    <svg viewBox="0 0 24 24" width={inner} height={inner}><path d={source.icon.path} /></svg>
  </span>;
  const Glyph = source?.type === 'glyph' ? source.icon : Fallback;
  return <span className="xm-plugin-icon" style={{ width: size, height: size }} data-testid={testId} aria-hidden="true"><Glyph size={Math.round(size * (small ? .8 : .47))} /></span>;
}
const logoSources = { micro: [microLight, microDark], symbol: [symbolLight, symbolDark], horizontal: [horizontalLight, horizontalDark], wordmark: [wordmarkLight, wordmarkDark] } as const;
// 同一窗口里有侧栏、标题、欢迎页和创作页等多处 Logo，只订阅一次根节点。
const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | undefined;
function subscribeTheme(listener: () => void) {
  themeListeners.add(listener);
  if (!themeObserver) {
    themeObserver = new MutationObserver(() => { for (const notify of themeListeners) notify(); });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size) return;
    themeObserver?.disconnect();
    themeObserver = undefined;
  };
}
function darkTheme() {
  return typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark';
}
export function Logo({ kind = 'horizontal', height = 32, testId }: BaseProps & { kind?: keyof typeof logoSources; height?: number }) {
  const t = useUiText();
  const dark = useSyncExternalStore(subscribeTheme, darkTheme, darkTheme);
  return <img className={'xm-logo xm-logo-' + kind} src={logoSources[kind][dark ? 1 : 0]} alt={t('brand')} height={height} data-testid={testId} />;
}
export function Kbd({ keys, testId }: BaseProps & { keys: string }) {
  const platform = typeof document === 'undefined' ? undefined : document.documentElement.dataset.os;
  const mac = platform ? platform === 'mac' : typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
  return <kbd className="xm-kbd" data-testid={testId}>{mac ? keys : keys.replaceAll('⌘', 'Ctrl')}</kbd>;
}
