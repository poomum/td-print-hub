# TD Print Hub

| ไฟล์ | หน้าที่ |
|---|---|
| `index.html` | หน้าเว็บ (GitHub Pages) |
| `p.html` | หน้าลูกค้า เก็บความสนใจอัตโนมัติ |
| `config.js` | ลิงก์ไปเซิร์ฟเวอร์กลาง |
| `worker.js`, `wrangler.toml`, `package.json` | เซิร์ฟเวอร์กลาง: ฐานข้อมูล ล็อกอิน LINE (Cloudflare) |

ห้ามอัปไฟล์ Backup (`.json` ที่ Export จากเว็บ) หรือ token ใดๆ ขึ้น repo นี้

## 1. GitHub
1. สร้าง repo ใหม่ `td-print-hub` แบบ Public แล้วอัปทุกไฟล์ในนี้
2. Settings > Pages > Deploy from a branch > `main` / `(root)`
3. ถ้าบัญชี GitHub ไม่ใช่ `poomum` ให้แก้ `ALLOWED_ORIGINS` ใน `wrangler.toml`

## 2. Cloudflare
1. dash.cloudflare.com > Workers & Pages > Create > Import a repository > เลือก `td-print-hub`
2. ชื่อ Worker ต้องเป็น `td-print-hub` · Deploy command: `npx wrangler deploy` · Deploy (ฐานข้อมูลสร้างให้เอง)
3. Worker > Settings > Variables and Secrets > เพิ่มแบบ **Secret** ชื่อ `SETUP_KEY` เป็นข้อความสุ่ม 16 ตัวขึ้นไป
4. คัดลอกลิงก์ `https://td-print-hub.….workers.dev` ไปใส่ใน `config.js` บน GitHub แล้ว Commit
5. เปิดหน้าเว็บ ใส่ `SETUP_KEY` แล้วตั้งรหัส Admin (รหัส Viewer สำหรับให้คนอื่นดูอย่างเดียว ไม่ใส่ก็ได้)
6. ตั้งค่า > Import Backup เพื่อใส่ข้อมูลเดิม

ลืมรหัส: กด "ลืมรหัส?" แล้วใช้ `SETUP_KEY` ตั้งใหม่ ข้อมูลไม่หาย

## 3. LINE
1. เปิด LINE Official Account และ Messaging API
2. เพิ่ม Secret ใน Cloudflare อีกสองตัว: `LINE_CHANNEL_SECRET`, `LINE_CHANNEL_ACCESS_TOKEN`
3. ในเว็บ แท็บ LINE คัดลอก Webhook URL ไปใส่ใน LINE Developers > Messaging API > Verify > เปิด Use webhook
4. ปิดข้อความตอบกลับอัตโนมัติใน LINE Official Account Manager เพื่อไม่ให้ตอบซ้ำ
5. แท็บ LINE > ใส่ MAC ของบอร์ด จะได้ Device key สำหรับเฟิร์มแวร์ และข้อความ/ลิงก์ QR สำหรับการ์ดลูกค้า

น้องส่งค่าแบตเมื่อเจอ Wi-Fi:
```
POST https://<worker>/device/battery
x-device-id: A1B2C3D4E5F6
x-device-key: <Device key>
content-type: application/json

{"battery": 28}
```
เตือนครั้งเดียวเมื่อแบต <= 30% และเตือนรอบใหม่ได้หลังชาร์จเกิน 50%

## 4. หน้าลูกค้าและความสนใจ
1. แท็บคลังโปรเจกต์ > เลือกเวอร์ชัน > อัปโหลดคลิป `.mp4`
2. กล่อง "หน้าลูกค้าของเวอร์ชันนี้" > ใส่ข้อมูล > ติ๊ก เปิดให้ชม > บันทึก
3. กดคัดลอกลิงก์ของแต่ละช่องทางไปวาง แล้วดูผลที่แท็บ ROI

เก็บเฉพาะคนที่เข้าหน้าลูกค้านี้ ไม่รวมคนดูคลิปใน Instagram / TikTok เอง

## 5. MCP
แท็บ MCP > สร้างลิงก์เชื่อมต่อใหม่ > เอาลิงก์ไปใส่ในโปรแกรม AI ที่รองรับ MCP (อ่านอย่างเดียว) ลิงก์นี้เป็นความลับ

## ถังขยะ
ของที่ลบกู้คืนได้ 30 วันที่ ตั้งค่า > ถังขยะ ครบแล้วลบถาวรเอง

## ควรรู้
- **ห้ามลบฐานข้อมูล `tdprint-hub-db`** กุญแจของเครื่องที่ขายไปแล้วอยู่ในนั้น ถ้าหายต้องแฟลชใหม่ทุกตัว
- Export Backup จากเว็บเป็นประจำ (ไม่รวมกุญแจเครื่องและรายชื่อ LINE)
- ไฟล์ละไม่เกิน 25 MB
- แฟลชบอร์ดใช้ Chrome หรือ Edge บนคอม และใช้ไฟล์ `.merged.bin`
- `config.js` เว้นว่าง = เก็บข้อมูลในเครื่องแบบเดิม
