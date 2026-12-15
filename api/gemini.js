// Vercel 美國伺服器中轉通道 (解決澳門/香港直連 Google Gemini API 的地區限制)
// 將此檔案放在 GitHub 專案的 api/gemini.js，Vercel 會自動部署在美國機房 (iad1)

module.exports = async function handler(req, res) {
    // 允許跨來源請求 (CORS)
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    // 標記此回應來自 Vercel 美國中轉通道，方便前端識別
    res.setHeader('X-Proxy-Source', 'vercel-us');

    // 處理瀏覽器預檢請求
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: { message: '只支援 POST 請求' } });
    }

    try {
        // 解析前端傳來的資料 (相容自動解析物件或原始字串格式)
        let body = {};
        if (typeof req.body === 'string') {
            body = JSON.parse(req.body);
        } else if (req.body && typeof req.body === 'object') {
            body = req.body;
        }

        const { apiKey, model, payload } = body;

        if (!apiKey || !model || !payload) {
            return res.status(400).json({ error: { message: '缺少必要參數 (apiKey, model 或 payload)' } });
        }

        // 由 Vercel 美國機房代為向 Google Gemini API 發送請求
        const googleUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const googleRes = await fetch(googleUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        const text = await googleRes.text();
        res.status(googleRes.status);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.send(text);
    } catch (error) {
        return res.status(500).json({
            error: { message: '美國中轉伺服器連線異常：' + (error.message || '未知錯誤') }
        });
    }
};
