import { NextResponse } from 'next/server';
import { DEFAULT_USER_AGENT } from '@/lib/user-agent';
import * as https from 'https';

export const runtime = 'nodejs';

// https agent with rejectUnauthorized: false for expired-cert image CDNs
const insecureHttpsAgent = new https.Agent({ rejectUnauthorized: false });

const IMAGE_FETCH_TIMEOUT_MS = 6000;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 3 * 60 * 1000;
const MAX_TRACKED_HOSTS = 500;

interface HostCircuitState {
  failures: number;
  openUntil: number;
}
const failedHostMap = new Map<string, HostCircuitState>();

function isHostCircuitOpen(host: string): boolean {
  const state = failedHostMap.get(host);
  if (!state) return false;
  if (state.openUntil > Date.now()) return true;
  if (state.openUntil > 0) {
    // 熔断到期，重置状态进入半开探测
    failedHostMap.delete(host);
  }
  return false;
}

function recordHostSuccess(host: string): void {
  failedHostMap.delete(host);
}

function recordHostFailure(host: string): void {
  if (!failedHostMap.has(host) && failedHostMap.size >= MAX_TRACKED_HOSTS) {
    const oldestKey = failedHostMap.keys().next().value;
    if (oldestKey) failedHostMap.delete(oldestKey);
  }
  const prev = failedHostMap.get(host) || { failures: 0, openUntil: 0 };
  const failures = prev.failures + 1;
  failedHostMap.set(host, {
    failures,
    openUntil: failures >= CIRCUIT_FAILURE_THRESHOLD ? Date.now() + CIRCUIT_OPEN_MS : 0,
  });
}

async function fetchWithInsecureHttps(imageUrl: string, fetchHeaders: HeadersInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(imageUrl);
    const options = {
      hostname: urlObj.hostname,
      path: urlObj.pathname + urlObj.search,
      method: 'GET',
      agent: insecureHttpsAgent,
      timeout: IMAGE_FETCH_TIMEOUT_MS,
      headers: fetchHeaders as Record<string, string>,
    };
    const req = https.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve(new Response(body, {
          status: res.statusCode ?? 200,
          headers: res.headers as Record<string, string>,
        }));
      });
    });
    req.on('timeout', () => {
      const timeoutErr = new Error('Image fetch timeout (6s)');
      timeoutErr.name = 'TimeoutError';
      req.destroy(timeoutErr);
    });
    req.on('error', reject);
    req.end();
  });
}

// 图片代理接口 - 解决防盗链和 Mixed Content 问题
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const imageUrl = searchParams.get('url');

  if (!imageUrl) {
    return NextResponse.json({ error: 'Missing image URL' }, { status: 400 });
  }

  // URL 格式验证
  let imageUrlObj: URL;
  try {
    imageUrlObj = new URL(imageUrl);
  } catch {
    return NextResponse.json({ error: 'Invalid URL format' }, { status: 400 });
  }

  const host = imageUrlObj.host;
  if (isHostCircuitOpen(host)) {
    return NextResponse.json(
      { error: 'Image host temporarily unavailable' },
      { status: 504, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    // 动态设置 Referer 和 Origin（根据图片源域名）
    const sourceOrigin = `${imageUrlObj.protocol}//${host}`;

    // 构建请求头
    const fetchHeaders: HeadersInit = {
      'Referer': sourceOrigin + '/',
      'Origin': sourceOrigin,
      'User-Agent': DEFAULT_USER_AGENT,
      'Accept': 'image/avif,image/webp,image/jxl,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'Accept-Encoding': 'gzip, deflate, br',
      'Connection': 'keep-alive',
    };

    let imageResponse: Response;
    try {
      imageResponse = await fetch(imageUrl, {
        signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
        headers: fetchHeaders,
      });
    } catch (fetchError: any) {
      // SSL cert error (e.g. expired cert) - retry with rejectUnauthorized: false
      if (imageUrl.startsWith('https://') && (fetchError.code === 'CERT_HAS_EXPIRED' || fetchError.cause?.code === 'CERT_HAS_EXPIRED' || fetchError.message?.includes('certificate'))) {
        imageResponse = await fetchWithInsecureHttps(imageUrl, fetchHeaders);
      } else {
        throw fetchError;
      }
    }

    // 收到上游HTTP响应即说明主机可达，清除熔断计数
    recordHostSuccess(host);

    if (!imageResponse.ok) {
      const errorResponse = NextResponse.json(
        {
          error: 'Failed to fetch image',
          status: imageResponse.status,
          statusText: imageResponse.statusText
        },
        { status: imageResponse.status }
      );
      // 错误响应不缓存，避免缓存失效的图片链接
      errorResponse.headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      return errorResponse;
    }

    const contentType = imageResponse.headers.get('content-type');

    if (!imageResponse.body) {
      return NextResponse.json(
        { error: 'Image response has no body' },
        { status: 500 }
      );
    }

    // 创建响应头
    const headers = new Headers();
    if (contentType) {
      headers.set('Content-Type', contentType);
    }

    // 传递Content-Length以支持进度显示和更好的缓存（如果上游提供）
    const contentLength = imageResponse.headers.get('content-length');
    if (contentLength) {
      headers.set('Content-Length', contentLength);
    }

    // 设置缓存头 - 缓存7天（604800秒），允许重新验证
    headers.set('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    headers.set('CDN-Cache-Control', 'public, s-maxage=604800');
    headers.set('Vercel-CDN-Cache-Control', 'public, s-maxage=604800');
    headers.set('Netlify-Vary', 'query');

    // 添加 CORS 支持
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');

    // 直接返回图片流
    return new Response(imageResponse.body, {
      status: 200,
      headers,
    });
  } catch (error: any) {
    recordHostFailure(host);

    // 错误类型判断
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return NextResponse.json(
        { error: 'Image fetch timeout (6s)' },
        { status: 504 }
      );
    }

    console.error('[Image Proxy] Error fetching image:', error?.message);
    return NextResponse.json(
      { error: 'Error fetching image', details: error?.message },
      { status: 500 }
    );
  }
}

// 处理 CORS 预检请求
export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    }
  });
}
