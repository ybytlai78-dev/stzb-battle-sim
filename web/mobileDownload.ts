/**
 * 手机浏览器访问提示：检测到移动端时，引导用户前往 GitHub 发布页下载安卓安装包。
 *
 * 口径：
 *  - 按 UA / 触屏特征判断设备，不用 `isMobileUI()`（它只是窄屏布局开关，桌面缩窗口也会命中）；
 *  - 安卓原生壳（Capacitor）内不弹，用户已经在用 App；
 *  - 第一次展示后，点「继续使用网页版」、关闭或点下载都会记住，本机不再提示；
 *  - 若启动时已有公告 / 声明弹窗，等它们关闭后再弹，避免多层遮罩叠在一起。
 */
import { Capacitor } from '@capacitor/core';

export type MobileDevice = 'android' | 'ios' | 'other' | 'desktop';

/** README 的下载入口同源：永远指向最新 Release 页（附件名随版本变化，不能写死 APK 文件名） */
export const MOBILE_DOWNLOAD_URL = 'https://github.com/ybytlai78-dev/stzb-battle-sim/releases/latest';
export const MOBILE_DOWNLOAD_DISMISS_KEY = 'stzb_mobile_download_prompt_dismissed';

/** 顶栏常驻的安卓下载入口；与一次性提示分开，关闭提示不会移除它。 */
export function mobileDownloadEntryHtml(): string {
  return `<a class="mobile-download-entry" href="${MOBILE_DOWNLOAD_URL}" target="_blank" rel="noopener noreferrer" title="下载安卓安装包（APK）：前往最新发布页" aria-label="下载安卓安装包（APK）"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7.5 10.5L12 15l4.5-4.5M5 20h14"/></svg>安卓下载</a>`;
}

interface NavigatorWithUserAgentData extends Navigator {
  userAgentData?: { mobile?: boolean };
}

export interface MobileDeviceHints {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  userAgentDataMobile?: boolean;
}

/** 只做设备归类：安卓 / iOS / 其它手机 / 桌面。纯函数，便于单测。 */
export function detectMobileDevice(hints: MobileDeviceHints = {}): MobileDevice {
  const nav = typeof navigator !== 'undefined' ? (navigator as NavigatorWithUserAgentData) : undefined;
  const ua = hints.userAgent ?? nav?.userAgent ?? '';
  const platform = hints.platform ?? nav?.platform ?? '';
  const touchPoints = hints.maxTouchPoints ?? nav?.maxTouchPoints ?? 0;
  const uaMobile = hints.userAgentDataMobile ?? Boolean(nav?.userAgentData?.mobile);

  // iPadOS 13+ 的 Safari 默认发桌面版 UA（Macintosh），要靠「Mac + 多点触控」认出来
  if (/iPad|iPhone|iPod/i.test(ua) || (platform === 'MacIntel' && touchPoints > 1)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  if (uaMobile || /Mobile|webOS|BlackBerry|IEMobile|Opera Mini|HarmonyOS|OpenHarmony/i.test(ua)) return 'other';
  return 'desktop';
}

function isNativeApp(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function isMobileDownloadDismissed(): boolean {
  try {
    return localStorage.getItem(MOBILE_DOWNLOAD_DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

export function markMobileDownloadDismissed(): void {
  try {
    localStorage.setItem(MOBILE_DOWNLOAD_DISMISS_KEY, '1');
  } catch {
    // 隐私模式 / 存储不可用：本次会话内仍然关闭，只是下次打开可能再提示
  }
}

/** 直接打开提示弹窗（调用方负责去重与时机）；返回弹窗根节点。 */
export function openMobileDownloadPrompt(device: MobileDevice): HTMLElement | null {
  if (typeof document === 'undefined' || device === 'desktop') return null;
  const existing = document.querySelector<HTMLElement>('.mobile-download-mask');
  if (existing) return existing;

  const ios = device === 'ios';
  const mask = document.createElement('div');
  mask.className = 'modal-mask page-mask mobile-download-mask';
  const modal = document.createElement('div');
  modal.className = 'modal page-modal mobile-download-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'mobile-download-title');
  modal.innerHTML = `
    <div class="m-head">
      <h3 id="mobile-download-title">移动端访问提示</h3>
      <span class="m-close" role="button" aria-label="关闭">×</span>
    </div>
    <div class="m-body mobile-download-body">
      <p class="mobile-download-lead">检测到你在使用${ios ? ' iPhone / iPad ' : '手机'}访问本站</p>
      <p class="mobile-download-desc">${
        ios
          ? '目前仅提供安卓安装包（APK），可继续使用已适配的网页版；也可前往发布页查看下载。'
          : '可下载安卓安装包（APK）安装到手机，也可以继续使用网页版。'
      }</p>
      <div class="mobile-download-actions">
        ${ios ? '' : '<a class="btn primary mobile-download-go" href="' + MOBILE_DOWNLOAD_URL + '" target="_blank" rel="noopener noreferrer">下载安卓安装包</a>'}
        <button type="button" class="btn ghost mobile-download-later">继续使用网页版</button>
      </div>
    </div>
  `;
  mask.appendChild(modal);
  document.body.appendChild(mask);

  const close = (dismiss = true): void => {
    if (dismiss) markMobileDownloadDismissed();
    mask.remove();
  };
  modal.querySelector('.m-close')!.addEventListener('click', () => close());
  modal.querySelector('.mobile-download-later')!.addEventListener('click', () => close());
  mask.addEventListener('click', (e) => {
    if (e.target === mask) close();
  });
  const go = modal.querySelector<HTMLAnchorElement>('.mobile-download-go');
  go?.addEventListener('click', () => {
    markMobileDownloadDismissed();
    window.setTimeout(() => mask.remove(), 0);
  });
  return mask;
}

let modalObserver: MutationObserver | null = null;

function waitForOtherModalsToClose(options: MobileDownloadOptions): void {
  if (modalObserver || typeof MutationObserver === 'undefined') return;
  modalObserver = new MutationObserver(() => {
    if (document.querySelector('.modal-mask, .bm-mask')) return;
    modalObserver?.disconnect();
    modalObserver = null;
    maybeAutoOpenMobileDownload(options);
  });
  modalObserver.observe(document.body, { childList: true, subtree: true });
}

export interface MobileDownloadOptions {
  /** 测试可注入；缺省走 Capacitor.isNativePlatform() */
  native?: boolean;
  /** 测试可注入；缺省读当前 navigator */
  hints?: MobileDeviceHints;
}

/**
 * 启动时调用：移动端浏览器且本机未关闭过提示时，自动弹下载引导。
 * 返回是否直接展示 / 等待其它弹窗关闭 / 跳过，便于测试与调用方判断。
 */
export function maybeAutoOpenMobileDownload(options: MobileDownloadOptions = {}): 'opened' | 'queued' | 'skipped' {
  if (typeof window === 'undefined' || typeof document === 'undefined') return 'skipped';
  if (options.native ?? isNativeApp()) return 'skipped';
  const device = detectMobileDevice(options.hints);
  if (device === 'desktop') return 'skipped';
  if (document.querySelector('.mobile-download-mask')) return 'opened';
  if (isMobileDownloadDismissed()) return 'skipped';
  if (document.querySelector('.modal-mask, .bm-mask')) {
    waitForOtherModalsToClose(options);
    return 'queued';
  }
  return openMobileDownloadPrompt(device) ? 'opened' : 'skipped';
}
