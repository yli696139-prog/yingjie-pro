/**
 * 影界 Pro Studio — Cloudflare Workers 单文件 AI 网关（v3）
 * 支持：LLM 分镜、ASR 字幕（支持独立分流 Groq）、TTS 配音、AI 生图、
 * 以及硅基流动异步视频生成（/v1/video/submit + /v1/video/status + 流式 MP4 代理）
 */

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 8192;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function fallbackSplitSegments(text) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  const parts = clean.split(/(?<=[，。！？,.!?\n])/).map(s => s.trim()).filter(Boolean);
  const list = parts.length ? parts : [clean];
  let cursor = 0;
  return list.map(line => {
    const dur = Math.max(1.2, Math.min(4.5, Number((line.length * 0.24).toFixed(2))));
    const seg = { start: Number(cursor.toFixed(2)), end: Number((cursor + dur).toFixed(2)), text: line };
    cursor += dur;
    return seg;
  });
}

export default {
  async fetch(request, env) {
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Auth-Token'
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const jsonResp = (obj, status = 200) =>
      new Response(JSON.stringify(obj), {
        status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' }
      });

    if (env.ACCESS_TOKEN) {
      const token = request.headers.get('X-Auth-Token') || '';
      if (token !== env.ACCESS_TOKEN) {
        return jsonResp({ error: '访问令牌校验失败（X-Auth-Token 不匹配）' }, 401);
      }
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const baseUrl = (env.API_BASE_URL || 'https://api.siliconflow.cn/v1').replace(/\/$/, '');
    const apiKey = env.API_KEY || '';
    const isSiliconFlow = baseUrl.includes('siliconflow');

    if (path === '/api/health') {
      return jsonResp({
        ok: true,
        provider: isSiliconFlow ? 'SiliconFlow' : (baseUrl.includes('groq') ? 'Groq' : 'OpenAI-Compatible'),
        hasKey: Boolean(apiKey),
        separateAsr: Boolean(env.ASR_BASE_URL && env.ASR_API_KEY),
        videoT2vModel: env.VIDEO_T2V_MODEL || 'Wan-AI/Wan2.2-T2V-A14B',
        videoI2vModel: env.VIDEO_I2V_MODEL || 'Wan-AI/Wan2.2-I2V-A14B'
      });
    }

    try {
      if (path === '/api/llm' && request.method === 'POST') {
        if (!apiKey) return jsonResp({ error: '未配置 API_KEY' }, 500);
        const { prompt } = await request.json();
        const model = env.LLM_MODEL || (isSiliconFlow ? 'deepseek-ai/DeepSeek-V3' : 'openai/gpt-oss-120b');
        const sysPrompt = '你是资深短视频导演。根据用户主题输出严格 JSON：{"shots":[{"subtitle":"不超过18字的吸睛口播字幕","duration":3}]}，共生成4到6个分镜，禁止输出任何 Markdown 代码块或多余解释。';

        const upstream = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            temperature: 0.7,
            messages: [
              { role: 'system', content: sysPrompt },
              { role: 'user', content: String(prompt || '') }
            ]
          })
        });

        const data = await upstream.json();
        if (!upstream.ok) return jsonResp({ error: data?.error?.message || data?.message || 'LLM 接口报错' }, upstream.status);

        const rawText = data?.choices?.[0]?.message?.content || '';
        const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        let parsed;
        try {
          parsed = JSON.parse(cleaned);
        } catch (_) {
          const lines = rawText.split(/\n+/).filter(Boolean).slice(0, 6);
          parsed = { shots: lines.map(l => ({ subtitle: l.replace(/^[-*\d.\s]+/, '').slice(0, 22), duration: 3 })) };
        }
        return jsonResp(parsed);
      }

      if (path === '/api/asr' && request.method === 'POST') {
        const asrBase = (env.ASR_BASE_URL || baseUrl).replace(/\/$/, '');
        const asrKey = env.ASR_API_KEY || apiKey;
        if (!asrKey) return jsonResp({ error: '未配置 API_KEY 或 ASR_API_KEY' }, 500);

        const asrIsSF = asrBase.includes('siliconflow');
        const model = env.ASR_MODEL || (asrIsSF ? 'FunAudioLLM/SenseVoiceSmall' : 'whisper-large-v3-turbo');

        const inForm = await request.formData();
        const audioFile = inForm.get('file');
        if (!audioFile) return jsonResp({ error: '缺少音频文件' }, 400);

        const outForm = new FormData();
        outForm.append('file', audioFile, 'audio.wav');
        outForm.append('model', model);
        if (!asrIsSF) outForm.append('response_format', 'verbose_json');

        const upstream = await fetch(`${asrBase}/audio/transcriptions`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${asrKey}` },
          body: outForm
        });

        const data = await upstream.json();
        if (!upstream.ok) return jsonResp({ error: data?.error?.message || data?.message || 'ASR 接口报错' }, upstream.status);

        if (!Array.isArray(data.segments) || data.segments.length === 0) {
          data.segments = fallbackSplitSegments(data.text);
        }
        return jsonResp(data);
      }

      if (path === '/api/tts' && request.method === 'POST') {
        if (!apiKey) return jsonResp({ error: '未配置 API_KEY' }, 500);
        const { text, voice } = await request.json();
        const model = env.TTS_MODEL || (isSiliconFlow ? 'FunAudioLLM/CosyVoice2-0.5B' : 'tts-1');

        let finalVoice = env.TTS_VOICE || voice || 'alloy';
        if (isSiliconFlow && !finalVoice.includes(':')) {
          finalVoice = `${model}:alex`;
        }

        const upstream = await fetch(`${baseUrl}/audio/speech`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, input: String(text || ''), voice: finalVoice, response_format: 'mp3' })
        });

        if (!upstream.ok) {
          const err = await upstream.text();
          return jsonResp({ error: 'TTS 接口报错: ' + err.slice(0, 180) }, upstream.status);
        }
        return new Response(upstream.body, {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': upstream.headers.get('Content-Type') || 'audio/mpeg' }
        });
      }

      if (path === '/api/image' && request.method === 'POST') {
        if (!apiKey) return jsonResp({ error: '未配置 API_KEY' }, 500);
        if (baseUrl.includes('groq')) {
          return jsonResp({ error: 'Groq 暂不提供生图接口，请将 API_BASE_URL 设为硅基流动' }, 400);
        }

        const { prompt } = await request.json();
        const model = env.IMG_MODEL || (isSiliconFlow ? 'Kwai-Kolors/Kolors' : 'dall-e-3');
        const imgSize = env.IMG_SIZE || (isSiliconFlow ? '576x1024' : '1024x1024');

        const body = isSiliconFlow
          ? { model, prompt: String(prompt || ''), image_size: imgSize }
          : { model, prompt: String(prompt || ''), size: imgSize, response_format: 'b64_json' };

        const upstream = await fetch(`${baseUrl}/images/generations`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });

        const data = await upstream.json();
        if (!upstream.ok) return jsonResp({ error: data?.error?.message || data?.message || '生图接口报错' }, upstream.status);

        const item = (Array.isArray(data.images) && data.images[0]) || (Array.isArray(data.data) && data.data[0]) || {};
        if (item.b64_json) return jsonResp({ b64_json: item.b64_json, url: item.url || null });
        if (item.url) {
          const imgRes = await fetch(item.url);
          if (imgRes.ok) {
            const b64 = arrayBufferToBase64(await imgRes.arrayBuffer());
            return jsonResp({ b64_json: b64, url: item.url });
          }
          return jsonResp({ b64_json: null, url: item.url });
        }
        return jsonResp({ error: '上游未返回有效图片地址' }, 502);
      }

      if (path === '/api/video/submit' && request.method === 'POST') {
        const vBase = (env.VIDEO_BASE_URL || baseUrl).replace(/\/$/, '');
        const vKey = env.VIDEO_API_KEY || apiKey;
        if (!vKey) return jsonResp({ error: '未配置 API_KEY 或 VIDEO_API_KEY' }, 500);

        const reqBody = await request.json();
        const mode = reqBody.mode === 'i2v' ? 'i2v' : 't2v';
        const prompt = String(reqBody.prompt || '').trim();
        if (!prompt) return jsonResp({ error: '请填写视频画面描述提示词' }, 400);

        const model = mode === 'i2v'
          ? (env.VIDEO_I2V_MODEL || 'Wan-AI/Wan2.2-I2V-A14B')
          : (env.VIDEO_T2V_MODEL || 'Wan-AI/Wan2.2-T2V-A14B');

        const allowedSizes = ['1280x720', '720x1280', '960x960'];
        const imageSize = allowedSizes.includes(reqBody.image_size) ? reqBody.image_size : '720x1280';

        const payload = { model, prompt, image_size: imageSize };
        if (reqBody.negative_prompt) payload.negative_prompt = String(reqBody.negative_prompt);
        if (Number.isInteger(reqBody.seed)) payload.seed = reqBody.seed;
        if (env.VIDEO_DURATION && Number(env.VIDEO_DURATION) > 0) payload.duration = Number(env.VIDEO_DURATION);

        if (mode === 'i2v') {
          if (!reqBody.image || typeof reqBody.image !== 'string') {
            return jsonResp({ error: '图生视频模式必须提供首帧参考图（Data URL 或公网图片链接）' }, 400);
          }
          payload.image = reqBody.image;
        }

        const upstream = await fetch(`${vBase}/video/submit`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${vKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });

        const data = await upstream.json().catch(() => ({}));
        if (!upstream.ok || !data.requestId) {
          const msg = data?.error?.message || data?.message || `提交失败 (${upstream.status})`;
          return jsonResp({
            error: msg + (msg.includes('Model') || msg.includes('model') ? '（如使用国内站，请在 Worker 环境变量将 VIDEO_T2V_MODEL / VIDEO_I2V_MODEL 切换为当前在架模型如 MiniMaxAI/MiniMax-H3）' : '')
          }, upstream.ok ? 502 : upstream.status);
        }

        return jsonResp({ requestId: data.requestId, model, mode, image_size: imageSize });
      }

      if (path === '/api/video/status' && request.method === 'POST') {
        const vBase = (env.VIDEO_BASE_URL || baseUrl).replace(/\/$/, '');
        const vKey = env.VIDEO_API_KEY || apiKey;
        if (!vKey) return jsonResp({ error: '未配置 API_KEY 或 VIDEO_API_KEY' }, 500);

        const { requestId } = await request.json();
        if (!requestId) return jsonResp({ error: '缺少 requestId' }, 400);

        const upstream = await fetch(`${vBase}/video/status`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${vKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: String(requestId) })
        });

        const data = await upstream.json().catch(() => ({}));
        if (!upstream.ok) {
          return jsonResp({ error: data?.error?.message || data?.message || `查询状态失败 (${upstream.status})` }, upstream.status);
        }

        const videoUrl = data?.results?.videos?.[0]?.url || data?.video_url || null;
        return jsonResp({
          status: data.status || 'InProgress',
          reason: data.reason || '',
          videoUrl,
          seed: data?.results?.seed ?? null
        });
      }

      if (path === '/api/video/proxy' && request.method === 'POST') {
        const { url: targetUrl } = await request.json();
        if (!targetUrl || !/^https:\/\/.+/i.test(targetUrl)) {
          return jsonResp({ error: '无效的视频下载地址' }, 400);
        }

        const upstream = await fetch(targetUrl);
        if (!upstream.ok) {
          return jsonResp({ error: `视频拉取失败 (${upstream.status})，可能已超过 10 分钟有效期` }, upstream.status);
        }

        const headers = new Headers(corsHeaders);
        headers.set('Content-Type', upstream.headers.get('Content-Type') || 'video/mp4');
        const len = upstream.headers.get('Content-Length');
        if (len) headers.set('Content-Length', len);

        return new Response(upstream.body, { status: 200, headers });
      }

      return jsonResp({ error: '未知接口路径：' + path }, 404);
    } catch (err) {
      return jsonResp({ error: err.message || '网关内部异常' }, 500);
    }
  }
};
