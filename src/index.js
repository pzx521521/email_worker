import PostalMime from "postal-mime";

async function streamToArrayBuffer(stream, streamSize) {
  let result = new Uint8Array(streamSize);
  let bytesRead = 0;
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    result.set(value, bytesRead);
    bytesRead += value.length;
  }
  return result;
}

async function getKeys(url, headers, pattern = null) {
  const scanUrl = pattern
    ? `${url}/scan/0/MATCH/${encodeURIComponent(pattern)}/COUNT/1000`
    : `${url}/scan/0/COUNT/1000`;
  const keysResponse = await fetch(scanUrl, {
    headers: headers
  });

  if (!keysResponse.ok) {
    throw new Error(`HTTP error! status: ${keysResponse.status}`);
  }

  const keysData = await keysResponse.json();
  //[ cursor, keys ]
  return keysData.result[1]; // 返回键列表
}

async function getValues(url, headers, keys) {
  const encodedKeys = keys.map((key) => encodeURIComponent(key));
  const valuesResponse = await fetch(`${url}/mget/${encodedKeys.join('/')}`, {
    headers: headers
  });

  if (!valuesResponse.ok) {
    throw new Error(`HTTP error! status: ${valuesResponse.status}`);
  }

  const valuesData = await valuesResponse.json();
  return valuesData.result;
}
function createResponseText(data, status = 200) {
  return new Response(data, {
    status,
    headers: {
      'content-type': 'text/plain',
      'Access-Control-Allow-Origin': '*'
    }
  });
}
function createResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

// 创建Redis请求头
function createRedisHeaders(env) {
  return {
    'Authorization': `Bearer ${env.UPSTASH_REDIS_REST_TOKEN}`,
    'Content-Type': 'application/json'
  };
}

// 获取键值对列表
async function getKeyValuePairs(env, pattern = null) {
  const headers = createRedisHeaders(env);
  const keys = await getKeys(env.UPSTASH_REDIS_REST_URL, headers, pattern);

  if (keys.length === 0) {
    return [];
  }

  const values = await getValues(env.UPSTASH_REDIS_REST_URL, headers, keys);
  return keys.map((key, index) => ({
    key: key,
    value: values[index]
  }));
}

// 路由: GET /
// 返回所有键列表，支持pattern过滤
async function handleGetKeys(env, pattern = null) {
  const headers = createRedisHeaders(env);
  const keys = await getKeys(env.UPSTASH_REDIS_REST_URL, headers, pattern);
  return createResponse({ keys });
}

// 路由: GET /all
// 返回所有键值对，支持pattern过滤
async function handleGetAll(env, pattern = null) {
  const result = await getKeyValuePairs(env, pattern);
  return createResponse({ result });
}

// 路由: GET /all/:digitFilter
// 返回匹配指定位数数字的第一个结果，支持pattern过滤
async function handleGetAllWithDigitFilter(env, digitFilter, pattern = null) {
  const result = await getKeyValuePairs(env, pattern);

  if (result.length === 0) {
    return createResponseText('');
  }

  const digitLength = parseInt(digitFilter);
  const regex = new RegExp(`\\b\\d{${digitLength}}\\b`);

  const filteredResult = result.find(item => {
    try {
      const content = JSON.parse(item.value).content.replace(/\s+/g, '');
      return regex.test(content);
    } catch {
      return false;
    }
  });

  if (filteredResult) {
    const content = JSON.parse(filteredResult.value).content.replace(/\s+/g, '');
    const match = content.match(regex);
    return createResponseText(match ? match[0] : '');
  }

  return createResponseText('');
}

// 判断 to / headerTo 是否以 nf_ 开头（不区分大小写）
function hasNfPrefix(...addresses) {
  return addresses.some((addr) => addr && String(addr).toLowerCase().startsWith('nf_'));
}

export default {
  async email(message, env) {
    // 先判断：未通过 SPF/DKIM/DMARC 的邮件无法转发，直接丢弃，不入库
    if (!message.canBeForwarded) {
      console.log('skip unauthenticated email', { from: message.from, to: message.to });
      return;
    }

    const { to } = message;
    const headerFrom = message.headers.get("from");
    const subject = message.headers.get("subject");
    const headerTo = message.headers.get("to");
    const isNf = hasNfPrefix(to, headerTo);

    const headers = createRedisHeaders(env);
    const rawEmail = await streamToArrayBuffer(message.raw, message.rawSize);
    const parser = new PostalMime();
    const parsedEmail = await parser.parse(rawEmail);

    const redisKey = `${headerFrom}|${to}|${headerTo}`;
    const ttl = 60 * 15;

    let content = parsedEmail.text ? parsedEmail.text : parsedEmail.html;
    content = content.replace(/\u0000+/g, "");

    const body = { "subject": subject, "content": content };
    const response = await fetch(`${env.UPSTASH_REDIS_REST_URL}/set/${encodeURIComponent(redisKey)}?ex=${ttl}`, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(body)
    });
    const result = await response.text();

    console.log('redis write', {
      key: JSON.stringify(redisKey),
      status: response.status,
      result,
    });
    if (!response.ok) throw new Error(`Redis 写入失败：${result}`);


    // nf_ 前缀：不转发到 QQ，直接丢弃
    if (isNf) {
      console.log(`skip forward for nf_ address: to=${to}, headerTo=${headerTo}`);
      return;
    }

    await message.forward("pzx521521@qq.com");
  },

  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const pathParts = url.pathname.split('/').filter(Boolean);

      // 获取 pattern 参数（如果存在）
      const pattern = url.searchParams.get('pattern');

      // 路径白名单：仅允许 /、/all、/all/:digits，其余一律 404
      const notFound = () => createResponse({ error: 'Not Found' }, 404);

      // 路由: GET /all/:digitFilter?pattern=xxx
      if (pathParts[0] === 'all' && pathParts.length === 2) {
        if (!/^\d+$/.test(pathParts[1])) return notFound();
        return await handleGetAllWithDigitFilter(env, pathParts[1], pattern);
      }

      // 路由: GET /all?pattern=xxx
      if (pathParts.length === 1 && pathParts[0] === 'all') {
        return await handleGetAll(env, pattern);
      }

      // 路由: GET /?pattern=xxx
      if (pathParts.length === 0) {
        return await handleGetKeys(env, pattern);
      }

      return notFound();

    } catch (error) {
      console.error('Error:', error);
      return createResponse({
        error: '处理请求时发生错误',
        message: error.message
      }, 500);
    }
  },
};

// 为了支持 CommonJS require
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { default: exports.default };
}
