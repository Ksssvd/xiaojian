// 4 套配色主题（名字和说明在 catalog.js 的 THEMES 里）
const SERIF = '"Songti SC", "STSong", "PingFang SC", serif';
const SANS = '"PingFang SC", "Hiragino Sans GB", "Heiti SC", sans-serif';

export const THEME_STYLES = {
  paper: {
    bg: '#F3EEE4', bg2: '#E8DFCF', ink: '#1F1B16', sub: '#6B6257', accent: '#C8623E', accent2: '#2F5D50',
    card: '#FBF8F2', line: 'rgba(31,27,22,0.13)', capBg: 'rgba(31,27,22,0.86)', capInk: '#FBF8F2',
    display: SERIF, body: SANS, displayWeight: 900,
  },
  night: {
    bg: '#0E0F12', bg2: '#1A1C22', ink: '#F2EEE6', sub: '#9A958C', accent: '#D9B26A', accent2: '#6FA3A0',
    card: '#1B1D23', line: 'rgba(242,238,230,0.13)', capBg: 'rgba(242,238,230,0.92)', capInk: '#0E0F12',
    display: SANS, body: SANS, displayWeight: 600,
  },
  clean: {
    bg: '#FFFFFF', bg2: '#EEF3FA', ink: '#1C2430', sub: '#5E6B7A', accent: '#2F6BFF', accent2: '#12A594',
    card: '#F4F7FC', line: 'rgba(28,36,48,0.10)', capBg: 'rgba(28,36,48,0.88)', capInk: '#FFFFFF',
    display: SANS, body: SANS, displayWeight: 700,
  },
  pop: {
    bg: '#FFD84D', bg2: '#FFC72E', ink: '#141414', sub: '#3A3426', accent: '#FF4F8B', accent2: '#1E5BFF',
    card: '#FFFFFF', line: 'rgba(20,20,20,0.16)', capBg: '#141414', capInk: '#FFD84D',
    display: SANS, body: SANS, displayWeight: 900,
  },
};

export function applyTheme(el, name) {
  const t = THEME_STYLES[name] || THEME_STYLES.paper;
  const vars = {
    '--bg': t.bg, '--bg2': t.bg2, '--ink': t.ink, '--sub': t.sub, '--accent': t.accent, '--accent2': t.accent2,
    '--card': t.card, '--line': t.line, '--cap-bg': t.capBg, '--cap-ink': t.capInk,
    '--display': t.display, '--body': t.body, '--dw': t.displayWeight,
  };
  for (const [k, v] of Object.entries(vars)) el.style.setProperty(k, String(v));
  return t;
}
