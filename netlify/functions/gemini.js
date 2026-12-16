// Netlify 美國伺服器中轉通道 (讓中國內地用戶免開 VPN 直接使用 AI 拍照掃描)
// 請將此檔案放在 GitHub 專案的 netlify/functions/gemini.js

exports.handler = async function (event, context) {
    const headers = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Content-Type': 'application/json; charset=utf-8'
    };

    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 200, headers, body: '' };
    }

    if (event.httpMethod !== 'POST') {
        return {
            statusCode: 405,
            headers,
            body: JSON.stringify({ error: { message: '只支援 POST 請求' } })
        };
    }

    try {
        const body = JSON.parse(event.body || '{}');
        // 優先使用前端設定的金鑰；若朋友沒填，則自動使用你在 Netlify 後台設定的 GEMINI_API_KEY
        const apiKey = (body.apiKey || process.env.GEMINI_API_KEY || '').trim();
        const { model, payload } = body;

        if (!apiKey) {
            return {
                statusCode: 400,
                headers,
                body: JSON.stringify({ error: { message: 'MISSING_API_KEY' } })
            };
        }

        if (!model || !payload) {
            return {
                statusCode: 400,
                headers,
                body: JSON.stringify({ error: { message: '缺少模型或圖片資料' } })
            };
        }

        const googleUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const googleRes = await fetch(googleUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        const text = await googleRes.text();
        return {
            statusCode: googleRes.status,
            headers,
            body: text
        };
    } catch (error) {
        return {
            statusCode: 500,
            headers,
            body: JSON.stringify({
                error: { message: 'Netlify 美國中轉通道連線異常：' + (error.message || '未知錯誤') }
            })
        };
    }
};
