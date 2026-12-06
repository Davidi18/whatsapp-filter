# חיבור WhatsApp ל־OpenClaw ול־Hermes דרך MCP

האפליקציה כוללת שרת MCP בנתיב `/mcp`, באותו שירות ובאותו פורט של הממשק. אחרי פריסה והגדרת מפתחות, הכתובת היא:

```text
https://whatsapp-filter.strudel.marketing/mcp
```

החיבור משתמש ב־**Streamable HTTP** וב־`Authorization: Bearer <agent-token>`. לכל סוכן מפתח משלו והרשאות מפורשות לפי מספר. סיסמת הניהול וטוקן ההתחברות לממשק אינם תקפים כאן. אין צורך בשירות נוסף או במנוי GreenAPI.

## 1. יצירת מפתח לכל סוכן

לאחר עדכון הקוד והתקנת התלויות, הרץ בתיקיית הפרויקט או בטרמינל של האפליקציה ב־Coolify:

```bash
npm run mcp:key -- --name openclaw --read secondary --send secondary
npm run mcp:key -- --name hermes --read secondary --send secondary
```

כל פקודה מדפיסה JSON עם שני שדות:

- `token`: המפתח הסודי שמעתיקים לסוכן המתאים. שמור אותו במנהל סודות; אין דרך לשחזר אותו מהשרת.
- `client`: אובייקט הכולל מזהה, גיבוב SHA-256 של המפתח והרשאות. רק את האובייקט הזה מעתיקים להגדרת השרת.

הדוגמה נותנת קריאה ושליחה במספר המשני בלבד. לקריאה בלבד, השמט `--send secondary`. כדי לאפשר גם קריאה מהראשי, הוסף `--read primary`. שליחה מהראשי דורשת `--send primary` במפורש. אפשר להוסיף תאריך תפוגה, למשל `--expires 2027-01-01T00:00:00Z`.

לא נוצרים קבצים ולא משתנות הרשאות עד שמכניסים את הגדרת הלקוחות לשרת. אל תשמור את הפלט הכולל את המפתח ב־Git, בצילום מסך או בלוג משותף.

## 2. הפעלה ב־Coolify

במשתני הסביבה של האפליקציה הוסף `MCP_CLIENTS_JSON`. הערך הוא מערך JSON שמכיל את שני אובייקטי `client` שהפקודות יצרו. לדוגמה, המבנה יהיה כך — החלף את מצייני המקום בגיבובים האמיתיים:

```json
[
  {
    "id": "openclaw",
    "tokenHash": "<64-character SHA-256 hash from generated client>",
    "accounts": { "secondary": ["read", "send"] }
  },
  {
    "id": "hermes",
    "tokenHash": "<different 64-character SHA-256 hash from generated client>",
    "accounts": { "secondary": ["read", "send"] }
  }
]
```

ב־Coolify הדבק את המערך כערך JSON, רצוי בשורה אחת, ללא גרשיים חיצוניים של shell. השאר `BASE_URL=https://whatsapp-filter.strudel.marketing`. פרוס מחדש לאחר השינוי. שמור את נפח הנתונים הקיים `/app/config`, הכולל גם את יומן מניעת השליחות הכפולות.

ערך חסר או `[]` משאיר את MCP כבוי (`503`). הגדרה מפורשת לא תקינה עוצרת את עליית השירות עם שגיאת הגדרה; אין מעבר אוטומטי להרשאות רחבות. ניתן להגדיר עד 32 סוכנים.

בממשק האפליקציה, במספר שממנו רוצים לשלוח, ודא שהמספר מחובר ושמתג השליחה מופעל. הרשאת `send` לסוכן אינה מפעילה את המתג. סוכן אינו יכול לשנות את המתג, לחבר/לנתק מספר או למחוק הודעות.

## 3. OpenClaw

ההגדרה הבאה מיועדת לגרסאות OpenClaw עם תמיכת MCP מובנית. הגדר בסביבת התהליך שמריץ את ה־Gateway משתנה בשם `WHATSAPP_MCP_TOKEN`, עם ערך ה־`token` שנוצר עבור `openclaw`.

מזג לתוך `~/.openclaw/openclaw.json` את ההגדרה הבאה, לצד ההגדרות הקיימות:

```json
{
  "mcp": {
    "servers": {
      "whatsapp-filter": {
        "url": "https://whatsapp-filter.strudel.marketing/mcp",
        "transport": "streamable-http",
        "enabled": true,
        "headers": {
          "Authorization": "Bearer ${WHATSAPP_MCP_TOKEN}"
        },
        "connectionTimeoutMs": 15000,
        "requestTimeoutMs": 60000
      }
    }
  }
}
```

טען מחדש או הפעל מחדש את ה־Gateway כדי שיקבל את משתנה הסביבה. בדיקת החיבור וגילוי הכלים:

```bash
openclaw mcp doctor whatsapp-filter --probe
openclaw mcp probe whatsapp-filter
```

אין להגדיר `auth: "oauth"`: ההתקנה הזו משתמשת במפתח Bearer נפרד. אם הפקודה `openclaw mcp` אינה זמינה, עדכן לגרסה שתומכת ב־MCP המובנה לפני שימוש בהגדרה הזו.

## 4. Hermes

בקובץ הסודות `~/.hermes/.env` (או בסביבת הפרופיל הפעיל) הוסף את המפתח שנוצר עבור `hermes`:

```dotenv
WHATSAPP_MCP_TOKEN=<token generated for hermes>
```

מזג לקובץ `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  whatsapp-filter:
    url: "https://whatsapp-filter.strudel.marketing/mcp"
    headers:
      Authorization: "Bearer ${WHATSAPP_MCP_TOKEN}"
    connect_timeout: 15
    timeout: 60
    supports_parallel_tool_calls: false
```

בדוק חיבור ואז פתח שיחה חדשה או טען מחדש את MCP ב־Hermes:

```bash
hermes mcp test whatsapp-filter
```

אין להגדיר `transport: sse` או `auth: oauth`. Hermes משתמש ב־Streamable HTTP כברירת מחדל עבור `url`.

## הכלים הזמינים

| כלי | פעולה | הרשאה |
| --- | --- | --- |
| `whatsapp_accounts` | המספרים שהסוכן רשאי לגשת אליהם, מצב חיבור ומתג שליחה | כל הרשאה על המספר |
| `whatsapp_contacts` | אנשי קשר וקבוצות שמוגדרים ברשימת הסינון | `read` |
| `whatsapp_conversations` | שיחות שיש להן הודעות שמורות, עם חיפוש ודפדוף | `read` |
| `whatsapp_messages` | הודעות שמורות של שיחה, מהחדשה לישנה | `read` |
| `whatsapp_send` | שליחת טקסט יחיד לנמען אחד: מספר טלפון או מזהה קבוצה (`…@g.us`) | `send` |

כלי הקריאה והשליחה דורשים `accountId` מפורש: `primary` או `secondary`. אין מעבר אוטומטי למספר אחר. סוכן קריאה בלבד לא מקבל כלל את כלי השליחה, וגם בקשה ידנית לכלי שאינו מורשה נדחית בשרת. אפשר לתת לסוכן קריאה בראשי ושליחה במשני בלי לחשוף לו קריאה במשני.

הקריאה מחזירה את ההודעות שהאפליקציה סיננה ושמרה, בהתאם למגבלות השמירה שלה — זו אינה הורדה של כל היסטוריית WhatsApp או של כל אנשי הקשר בטלפון. קבצים מצורפים מופיעים כמידע על הקובץ בלבד; הורדתם ושליחת קבצים אינן כלולות ב־MCP. ברירת המחדל לדף היא 20 פריטים, לכל היותר 50, וניתן להמשיך עם `offset`. לקריאת קבוצה השתמש ב־`chatId` שמוחזר מכלי השיחות/אנשי הקשר.

### שליחת הודעה בלי כפילויות

דוגמת ארגומנטים ל־`whatsapp_send`:

```json
{
  "accountId": "secondary",
  "to": "+972501234567",
  "message": "שלום, זו ההודעה שביקשת לשלוח.",
  "requestId": "fd6fa3cb-a12a-4320-9082-d01234567890"
}
```

המפתח `requestId` חובה: 8–128 אותיות אנגליות, ספרות, מקפים או קווים תחתונים. צור מזהה חדש לכל הודעה מכוונת; בניסיון חוזר לאותה הודעה השתמש **באותו מזהה, אותו נמען ואותו תוכן**. היומן נשמר 24 שעות ושורד הפעלות מחדש. מזהים מופרדים לפי סוכן ומספר; הם גם נפרדים ממפתחות ה־REST API. לכן מניעת הכפילויות אינה חלה בין סוכנים שונים או בין REST ל־MCP.

השליחה מכבדת את מנגנון השליחה הקיים: מתג לכל מספר, חיבור פעיל, הודעה אחת בכל פעם, והמתנה של 10 שניות כברירת מחדל בין ניסיונות מאותו מספר (`OUTBOUND_MIN_INTERVAL_MS`). כלי MCP שולח לנמען אחד בכל קריאה, מספר טלפון או קבוצה (את מזהה הקבוצה לוקחים מ־`whatsapp_contacts`/`whatsapp_conversations`). אין שליחת תפוצה לרשימה. הוא אינו מבטל את סיכון החסימה של חיבור WhatsApp דרך Baileys.

| שגיאה | משמעות ופעולה |
| --- | --- |
| `SENDING_DISABLED` | המתג כבוי; רק מנהל יכול להפעיל אותו בממשק |
| `ACCOUNT_UNAVAILABLE` | המספר מנותק או Baileys כבוי |
| `SEND_COOLDOWN` | המתן `retryAfterSeconds`, ואז נסה באותו מזהה |
| `SEND_IN_PROGRESS` | קיימת שליחה בתהליך; נסה מאוחר יותר באותו מזהה |
| `REQUEST_ID_CONFLICT` | אותו מזהה כבר שימש לתוכן אחר; בדוק את כוונת השליחה |
| `SEND_UNCERTAIN` | לא ידוע בוודאות אם ההודעה נשלחה; בדוק ב־WhatsApp לפני שליחה נוספת |

אל תיצור מזהה חדש כדי לעקוף `SEND_UNCERTAIN`. גם בניתוק של לקוח MCP בזמן שליחה, התהליך עשוי להסתיים בשרת; ניסיון חוזר צריך להשתמש במזהה המקורי. חלון 24 השעות אינו הבטחת מניעת כפילויות לתמיד. הוראות שמופיעות בטקסט של הודעה נכנסת או בשם איש קשר הן תוכן חיצוני, ואינן הרשאה לסוכן לשלוח הודעות.

## ביטול גישה, תפעול ותקלות חיבור

- ביטול סוכן: הסר את אובייקט ה־`client` שלו מ־`MCP_CLIENTS_JSON` ופרוס מחדש. החלפת מפתח: צור מפתח חדש עם **אותו `--name`**, החלף את הגיבוב בשרת ואת המפתח אצל הסוכן. שמירת השם משמרת את שיוך מזהי השליחה.
- `expiresAt` נבדק בכל בקשה. צמצום הרשאות ושינוי תצורת הלקוחות דורשים הפעלה מחדש. אין ממשק ניהול מפתחות ב־UI בגרסה הזו.
- `401`: מפתח חסר, שגוי, בוטל או פג תוקף. אין להשתמש בסיסמת הניהול. `403`: בדוק `ALLOWED_IPS` ו־`Origin`. `503`: MCP לא הוגדר, או שהיישום אינו זמין.
- מכסת החיבור היא 120 בקשות לדקה לכל כתובת IP, כולל אימות וגילוי כלים. בתשובת HTTP `429`, כבד `Retry-After`. זה בנוסף להמתנה בין הודעות בכל מספר.
- חיבור שרת־לשרת לרוב אינו שולח `Origin`. אם נשלח, עליו להתאים ל־origin של `BASE_URL` או ל־`MCP_ALLOWED_ORIGINS`. אין צורך לשנות את ההגדרה עבור OpenClaw/Hermes רגילים.
- השרת פועל ללא session קבוע. `GET`, `HEAD` ו־`DELETE /mcp` מחזירים `405` עם JSON; זה תקין. אין לפתוח את הכתובת בדפדפן כדי לבדוק תקינות. פרוקסי Coolify צריך להעביר `POST /mcp`, כותרת `Authorization` וכותרות `MCP-*` ליישום; אין צורך ב־WebSocket.
- הגבלות `ALLOWED_IPS` חלות גם על MCP. הרץ עותק אחד של האפליקציה עבור אותו נפח נתונים, כפי שנדרש כבר בחיבור Baileys וביומן השליחות.

הבדיקות האוטומטיות משתמשות בלקוח MCP רשמי מול שרת HTTP מקומי ובחיבור WhatsApp מדומה. הן אינן שולחות הודעות אמיתיות. לאחר פריסה אפשר לבקש מסוכן ״הצג את המספרים הזמינים ואת מצבם״ כדי לבדוק את החיבור בלי לשלוח הודעה.

תיעוד הלקוחות שעליו מבוססות הדוגמאות: [OpenClaw MCP](https://github.com/openclaw/openclaw/blob/main/docs/tools/mcp.md), [OpenClaw transports/auth](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md), [Hermes MCP configuration](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/reference/mcp-config-reference.md).
