const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

const BUYING_SIGNAL_REGEX =
    /(robux|rbx|r\$|nitro|boost|kitne|kitnay|price|rate|cost|how much|buy|kharid|chahiye|easypaisa|jazzcash|sadapay|nayapay|binance|usdt|crypto|ltc|gamepass|tax|legit|trusted|mehenga|expensive|sasta|cheap|discount|bulk|rs\.?|pkr|\$|rupay|rupees)/i;

function hasBuyingSignal(text) {
    if (!text || text.length < 4 || text.length > 260) return false;
    return BUYING_SIGNAL_REGEX.test(text);
}

function extractRobuxAmount(text) {
    const m1 = text.match(/\b(\d+(?:\.\d+)?)\s*(k)?\s*(?:robux|rbx|r\$|rb)\b/i);
    const m2 = text.match(/\b(?:robux|rbx|r\$|rb)\s*(\d+(?:\.\d+)?)\s*(k)?\b/i);
    const m = m1 || m2;
    if (!m) return null;
    let qty = parseFloat(m[1]);
    if (m[2]) qty *= 1000;
    qty = Math.round(qty);
    return (qty >= 10 && qty <= 500000) ? qty : null;
}

function extractBudget(text) {
    const pkr = text.match(/\b(\d+(?:\.\d+)?)\s*(k)?\s*(?:pkr|rs\.?|rupay|rupees|rupee)\b/i);
    if (pkr) {
        let amt = parseFloat(pkr[1]);
        if (pkr[2]) amt *= 1000;
        return { amount: Math.round(amt), currency: 'PKR' };
    }
    const usd = text.match(/(?:\$\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*(?:usd|usdt|dollars?))/i);
    if (usd) {
        const amt = parseFloat(usd[1] || usd[2]);
        return { amount: amt, currency: 'USD' };
    }
    return null;
}

// Instant zero-cost fallback agar Gemini key na ho ya API slow ho
function regexFallback(rawText, cfg) {
    const text = rawText.toLowerCase();
    const isUrdu = /(kitne|kitnay|hai|hain|kaise|chahiye|rupay|mehenga|sasta|chalta|bhai|yaar)/i.test(text);
    const language = isUrdu ? 'roman_urdu' : 'english';

    const qty = extractRobuxAmount(text);
    const budget = extractBudget(text);

    if (/(mehenga|expensive|rate zyada|bohat zyada|sasta|too high|overpriced)/i.test(text)) {
        return {
            shouldReply: true,
            confidence: 0.9,
            intent: 'objection_price',
            robuxQty: qty || 1000,
            budgetAmount: null,
            budgetCurrency: null,
            isWhale: (qty || 0) >= cfg.whaleMinRobux,
            language,
            shortHook: isUrdu
                ? 'Gamepass aur Instant rates mein farq hota hai — neeche exact breakdown aur 1-time discount check karo.'
                : 'Rates vary by delivery speed — check the tax breakdown and a 1-time starter discount below.',
            source: 'regex'
        };
    }

    if (budget && /(robux|rbx|r\$|kitne|milenge|ayenge|how many|get)/i.test(text)) {
        const isWhale = (budget.currency === 'PKR' && budget.amount >= 10000) || (budget.currency !== 'PKR' && budget.amount >= 35);
        return {
            shouldReply: true,
            confidence: 0.9,
            intent: 'budget_reverse',
            robuxQty: null,
            budgetAmount: budget.amount,
            budgetCurrency: budget.currency,
            isWhale,
            language,
            shortHook: isUrdu
                ? 'Tumhare budget ke hisaab se exact Robux calculation yeh rahi:'
                : 'Here is how much Robux your budget gets right now:',
            source: 'regex'
        };
    }

    if (qty || (/(kitne|kitnay|price|rate|cost|how much|\?)/i.test(text) && /(robux|rbx|r\$)/i.test(text))) {
        const finalQty = qty || 1000;
        const isWhale = finalQty >= cfg.whaleMinRobux || /(bulk|reseller|wholesale)/i.test(text);
        return {
            shouldReply: true,
            confidence: 0.9,
            intent: isWhale ? 'bulk_whale' : 'price_qty',
            robuxQty: finalQty,
            budgetAmount: null,
            budgetCurrency: null,
            isWhale,
            language,
            shortHook: isUrdu
                ? 'Live rate neeche lock kar diya hai — order channel mein ja kar ticket khol lo:'
                : 'Live quote locked below — head to the order channel below to buy:',
            source: 'regex'
        };
    }

    if (/(easypaisa|jazzcash|sadapay|nayapay|binance|usdt|crypto|ltc|payment|pay kaise)/i.test(text) &&
        /(hai|chalta|accept|kaise|how|method|\?|kar)/i.test(text)) {
        return {
            shouldReply: true,
            confidence: 0.88,
            intent: 'payment',
            robuxQty: null,
            budgetAmount: null,
            budgetCurrency: null,
            isWhale: false,
            language,
            shortHook: isUrdu
                ? 'Local Pakistan aur International dono payment methods accepted hain:'
                : 'We accept both local and international payment methods:',
            source: 'regex'
        };
    }

    if (/(gamepass|game pass|30%|tax|kaise banau|how to make)/i.test(text) &&
        /(kaise|how|banau|banta|help|guide|\?)/i.test(text)) {
        return {
            shouldReply: true,
            confidence: 0.88,
            intent: 'gamepass_help',
            robuxQty: null,
            budgetAmount: null,
            budgetCurrency: null,
            isWhale: false,
            language,
            shortHook: isUrdu
                ? 'Gamepass banana sirf 30 seconds ka kaam hai — quick steps yeh rahe:'
                : 'Creating a Gamepass takes 30 seconds — follow these steps:',
            source: 'regex'
        };
    }

    if (/(legit|scam|trusted|real|proof|vouch|delivery time|kitna time)/i.test(text) &&
        /(hai|is this|kitna|how long|\?|kya)/i.test(text)) {
        return {
            shouldReply: true,
            confidence: 0.88,
            intent: 'trust_check',
            robuxQty: null,
            budgetAmount: null,
            budgetCurrency: null,
            isWhale: false,
            language,
            shortHook: isUrdu
                ? 'Live vouches aur verified delivery speed khud check kar lo:'
                : 'Check our verified customer vouches and delivery speed below:',
            source: 'regex'
        };
    }

    return null;
}

async function analyzeBuyerMessage(messageText, cfg) {
    if (!hasBuyingSignal(messageText)) return null;

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey.includes('PASTE_YOUR')) {
        return regexFallback(messageText, cfg);
    }

    const systemPrompt = `
You are a silent sales intent classifier for a Roblox Robux & Discord digital goods server (Pakistan + International).
Analyze the public chat message (English, Urdu, or Roman Urdu slang).
Return ONLY valid JSON with these exact keys:
{
  "shouldReply": boolean,
  "confidence": number,
  "intent": "price_qty" | "budget_reverse" | "payment" | "gamepass_help" | "objection_price" | "trust_check" | "bulk_whale" | "none",
  "robuxQty": number | null,
  "budgetAmount": number | null,
  "budgetCurrency": "PKR" | "USD" | "USDT" | null,
  "isWhale": boolean,
  "language": "roman_urdu" | "english",
  "shortHook": string
}

Rules:
- Set shouldReply=false and intent="none" for casual jokes, arguing, or non-buying chat.
- "500 rupay mein kitne robux?" -> intent="budget_reverse", budgetAmount=500, budgetCurrency="PKR".
- "2.5k rbx kitne ke?" -> intent="price_qty", robuxQty=2500.
- If robuxQty >= ${cfg.whaleMinRobux} or budgetAmount >= 10000 PKR or >= 35 USD or mentions bulk/reseller -> isWhale=true.
- If user says price is high ("mehenga hai", "expensive") -> intent="objection_price".
- shortHook: max 18 words, natural peer tone matching user's language, no emoji spam.
- Rates: Instant=${cfg.rates.pkrInstant} PKR/R$, Gamepass=${cfg.rates.pkrGamepass} PKR/R$, USD=$${cfg.rates.usdPer1k}/1k.
`.trim();

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`;

    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: `Message: "${messageText}"` }] }],
                systemInstruction: { parts: [{ text: systemPrompt }] },
                generationConfig: {
                    temperature: 0.1,
                    responseMimeType: 'application/json'
                }
            })
        });

        if (!res.ok) return regexFallback(messageText, cfg);
        const data = await res.json();
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!raw) return regexFallback(messageText, cfg);

        const parsed = JSON.parse(raw);
        if (!parsed.shouldReply || parsed.confidence < 0.82 || parsed.intent === 'none') {
            return null;
        }
        parsed.source = 'gemini';
        return parsed;
    } catch (err) {
        console.error('Gemini fallback triggered:', err.message);
        return regexFallback(messageText, cfg);
    }
}

module.exports = { analyzeBuyerMessage };
