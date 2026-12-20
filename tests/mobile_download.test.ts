// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MOBILE_DOWNLOAD_DISMISS_KEY,
  MOBILE_DOWNLOAD_URL,
  detectMobileDevice,
  isMobileDownloadDismissed,
  maybeAutoOpenMobileDownload,
  mobileDownloadEntryHtml,
  openMobileDownloadPrompt,
} from '../web/mobileDownload';

const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36';
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '';
});

afterEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
});

describe('移动端识别', () => {
  it('区分安卓 / iOS / 其它手机 / 桌面', () => {
    expect(detectMobileDevice({ userAgent: ANDROID_UA })).toBe('android');
    expect(detectMobileDevice({ userAgent: IPHONE_UA })).toBe('ios');
    expect(detectMobileDevice({ userAgent: DESKTOP_UA })).toBe('desktop');
    expect(detectMobileDevice({ userAgent: '', userAgentDataMobile: true })).toBe('other');
  });

  it('iPadOS 桌面版 UA 用 Mac + 多点触控识别为 iOS', () => {
    expect(
      detectMobileDevice({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5,
      }),
    ).toBe('ios');
    expect(detectMobileDevice({ userAgent: DESKTOP_UA, platform: 'Win32', maxTouchPoints: 0 })).toBe('desktop');
  });
});

describe('自动下载提示', () => {
  it('桌面端与原生壳不弹', () => {
    expect(maybeAutoOpenMobileDownload({ native: false, hints: { userAgent: DESKTOP_UA } })).toBe('skipped');
    expect(maybeAutoOpenMobileDownload({ native: true, hints: { userAgent: ANDROID_UA } })).toBe('skipped');
    expect(document.querySelector('.mobile-download-mask')).toBeNull();
  });

  it('安卓手机弹出下载入口，关闭后本机不再提示', () => {
    const result = maybeAutoOpenMobileDownload({ native: false, hints: { userAgent: ANDROID_UA } });
    expect(result).toBe('opened');
    const mask = document.querySelector<HTMLElement>('.mobile-download-mask')!;
    expect(mask).not.toBeNull();
    expect(mask.textContent).toContain('检测到你在使用手机访问本站');
    const link = mask.querySelector<HTMLAnchorElement>('.mobile-download-go')!;
    expect(link.href).toBe(MOBILE_DOWNLOAD_URL);
    expect(link.target).toBe('_blank');

    mask.querySelector<HTMLElement>('.mobile-download-later')!.click();
    expect(document.querySelector('.mobile-download-mask')).toBeNull();
    expect(isMobileDownloadDismissed()).toBe(true);
    expect(localStorage.getItem(MOBILE_DOWNLOAD_DISMISS_KEY)).toBe('1');
    expect(maybeAutoOpenMobileDownload({ native: false, hints: { userAgent: ANDROID_UA } })).toBe('skipped');
  });

  it('iOS 提示说明只有安卓安装包，不显示下载按钮', () => {
    openMobileDownloadPrompt('ios');
    const mask = document.querySelector<HTMLElement>('.mobile-download-mask')!;
    expect(mask.textContent).toContain('iPhone / iPad');
    expect(mask.textContent).toContain('目前仅提供安卓安装包（APK）');
    expect(mask.querySelector('.mobile-download-go')).toBeNull();
    expect(mask.querySelector('.mobile-download-later')).not.toBeNull();
  });

  it('公告 / 声明弹窗还开着时排队，等它们关闭后再弹', async () => {
    const other = document.createElement('div');
    other.className = 'modal-mask page-mask';
    document.body.appendChild(other);

    expect(
      maybeAutoOpenMobileDownload({ native: false, hints: { userAgent: ANDROID_UA } }),
    ).toBe('queued');
    expect(document.querySelector('.mobile-download-mask')).toBeNull();

    other.remove();
    await flush();
    expect(document.querySelector('.mobile-download-mask')).not.toBeNull();
  });

  it('已打开时不叠第二个提示，点下载入口也会记住已提示', async () => {
    openMobileDownloadPrompt('android');
    expect(maybeAutoOpenMobileDownload({ native: false, hints: { userAgent: ANDROID_UA } })).toBe('opened');
    expect(document.querySelectorAll('.mobile-download-mask')).toHaveLength(1);
    const go = document.querySelector<HTMLAnchorElement>('.mobile-download-go')!;
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    go.dispatchEvent(event);
    await flush();
    expect(isMobileDownloadDismissed()).toBe(true);
    expect(document.querySelector('.mobile-download-mask')).toBeNull();
  });
});

describe('常驻安卓下载入口', () => {
  it.each([
    ['继续使用网页版', '.mobile-download-later'],
    ['右上角关闭', '.m-close'],
  ])('%s 关掉自动提示后，下载入口仍然保留', (_label, closeSelector) => {
    const header = document.createElement('header');
    header.innerHTML = mobileDownloadEntryHtml();
    document.body.appendChild(header);

    const entry = (): HTMLAnchorElement | null =>
      document.querySelector<HTMLAnchorElement>('.mobile-download-entry');
    expect(entry()?.href).toBe(MOBILE_DOWNLOAD_URL);
    expect(entry()?.target).toBe('_blank');
    expect(entry()?.textContent).toContain('安卓下载');

    expect(maybeAutoOpenMobileDownload({ native: false, hints: { userAgent: ANDROID_UA } })).toBe('opened');
    document.querySelector<HTMLElement>(`.mobile-download-mask ${closeSelector}`)!.click();

    expect(isMobileDownloadDismissed()).toBe(true);
    expect(document.querySelector('.mobile-download-mask')).toBeNull();
    expect(entry()?.isConnected).toBe(true);
    expect(entry()?.href).toBe(MOBILE_DOWNLOAD_URL);
    expect(maybeAutoOpenMobileDownload({ native: false, hints: { userAgent: ANDROID_UA } })).toBe('skipped');
    expect(entry()?.isConnected).toBe(true);
  });
});
