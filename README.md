# mbbank-lsgd-vision

Thư viện MB Bank Internet Banking cho Node.js và Python, không phụ thuộc package npm bên thứ ba và không cần trình duyệt headless. Thực thi trực tiếp module mã hóa Go WASM của MB Bank trong `node:vm`, giải captcha ảnh bằng thuật toán thị giác máy tính thuần OpenCV + NumPy, và cung cấp đầy đủ công cụ cho doanh nghiệp, hệ thống POS và loa đọc thông báo chuyển khoản thành công.

`MbBankClient` hoạt động hoàn toàn theo yêu cầu (on-demand) như một SDK tiêu chuẩn, không tự tạo tiến trình chạy ngầm. Khi cần nhận biến động số dư độ trễ thấp cho loa thông báo hoặc webhook, người dùng chủ động kích hoạt module `TransferMonitor` tùy chọn và toàn quyền kiểm soát chu kỳ kiểm tra.

---

## Tính năng chính

| Nhóm tính năng | Thành phần | Mô tả |
| --- | --- | --- |
| Lõi MB Bank SDK | `MbBankClient` | Đăng nhập Go `main.wasm` (`window.bder`), tự đồng bộ `DFT`, giải captcha OpenCV + NumPy, tự hồi phiên khi gặp `GW100` / `GW200` / `401` / `403`, tự tải mới WASM khi gặp `ACTPROT_002` |
| Dữ liệu tài khoản & ngân hàng | `getBalance`, `getAccountBalance`, `getTransactions`, `inquiryAccountName`, `getCardList`, `getSavingList`, `getLoanList`, `getBankList`, `findBank`, `getBeneficiaries`, `getBulkPaymentStatus`, `getBiometricStatus`, `request` | Đầy đủ endpoint truy vấn thật từ `online.mbbank.com.vn` (bao gồm tra cứu tên chủ tài khoản 118 ngân hàng), kèm `request()` để gọi mọi endpoint MB khác |
| Nhận biến động siêu nhanh (tùy chọn) | `TransferMonitor` (`mode: 'balance-delta'`) | Theo dõi số dư bằng API `getBalance` siêu nhẹ (~100 ms); ngay khi `currentBalance` hoặc `availableBalance` thay đổi, lập tức kéo LSGD để phát sự kiện `credit` gần như tức thời mà không làm nghẽn API lịch sử |
| Giọng đọc thông báo chuyển khoản | `vndToVietnameseWords`, `formatPaymentAnnouncement` | Chuyển đổi chính xác số tiền VND sang chữ tiếng Việt chuẩn ngữ pháp (xử lý `lẻ`, `mươi`, `mốt`, `tư`, `lăm`, `không trăm`, `nghìn`, `triệu`, `tỷ`) để đưa thẳng vào loa thanh toán hoặc động cơ TTS |
| Sinh mã VietQR chuẩn NAPAS 247 | `buildVietQrPayload`, `buildVietQrImageUrl` | Sinh chuỗi EMVCo QR kèm CRC-16 ngoại tuyến (không cần gọi API ngoài) cho máy in bill / POS, hoặc link ảnh `vietqr.io` |
| Đẩy sự kiện doanh nghiệp | `createWebhookForwarder` | Gửi JSON webhook kèm chữ ký `HMAC-SHA256` (`X-MB-Signature`) và retry exponential backoff sang POS, ERP, Telegram, Zalo OA hoặc máy chủ loa thông báo |

---

## Kiến trúc hệ thống

```text
+-----------------------------------------------------------------------+
|                         MbBankClient (SDK)                            |
|                                                                       |
|  1. Warmup /pl/login + /akam           -> Cookie Jar                  |
|  2. POST getServerTime                 -> DFT = serverTs - localSec   |
|  3. POST getCaptchaImage               -> PNG Base64 (160x50)         |
|  4. Bridge stdio (src/vision.mjs)      <-> vision/mb-captcha.py       |
|  5. MD5(password) + main.wasm (bder)   -> { dataEnc }                 |
|  6. POST /internetbanking/v2.0/doLogin -> sessionId                   |
+-----------------------------------+-----------------------------------+
                                    |
         +--------------------------+--------------------------+
         v                                                     v
  Gọi trực tiếp (On-demand)                     TransferMonitor (Tùy chọn)
  - getBalance / getAccountBalance              - Bước 1: getBalance (~100 ms)
  - getTransactions / getTransactionHistory     - Số dư đổi -> kéo LSGD ngay
  - getCardList / getSavingList / getLoanList   - Khử trùng lặp (memory / DB)
  - getBankList / getExchangeRate / request     - Phát event 'credit' + câu TTS
                                                - Đẩy Webhook HMAC / Loa POS
```

---

## Cấu trúc thư mục

```text
mbbank-lsgd-vision/
├── src/
│   ├── index.mjs           Điểm xuất toàn bộ thư viện
│   ├── client.mjs          MbBankClient, toàn bộ endpoint MB Bank và hàm parse/chuẩn hóa
│   ├── monitor.mjs         TransferMonitor (hai tầng balance-delta) và Webhook forwarder
│   ├── speech.mjs          Đọc số tiền VND tiếng Việt và tạo câu thông báo cho loa TTS
│   ├── vietqr.mjs          Sinh chuỗi EMVCo VietQR (CRC-16) và URL ảnh VietQR
│   ├── wasm.mjs            Sandbox node:vm nạp Go main.wasm và gọi window.bder
│   └── vision.mjs          Cầu nối tiến trình Python qua stdio (tự khởi động lại nếu lỗi)
├── vision/
│   ├── mb-captcha.py       Thuật toán lọc nhiễu, tách ký tự dính và chấm điểm OpenCV + NumPy
│   └── mb-templates.npz    Tập vector đặc trưng dựng sẵn từ font DejaVuSans-Bold
├── scripts/
│   └── sync-wasm.mjs       Tải mới scripts.js + main.wasm từ MB hoặc trích từ file HAR
├── test/
│   └── suite.test.mjs      Bộ kiểm thử trực tiếp với API thật của MB Bank
├── .env.example            Mẫu biến môi trường
├── requirements.txt        Thư viện Python cần thiết
└── package.json
```

---

## Yêu cầu hệ thống

- Node.js `>= 20.0.0` (khuyến nghị `22.x`)
- Python `>= 3.10`
- Các thư viện Python trong `requirements.txt` (`opencv-python`, `numpy`, `Pillow`)

---

## Cài đặt

```bash
git clone https://github.com/justcallNckx/mbbank-lsgd-vision.git
cd mbbank-lsgd-vision
python -m venv .venv
```

Kích hoạt môi trường ảo và cài thư viện Python:

- Windows PowerShell:
  ```powershell
  .\.venv\Scripts\Activate.ps1
  pip install -r requirements.txt
  ```
- Linux / macOS:
  ```bash
  source .venv/bin/activate
  pip install -r requirements.txt
  ```

Đồng bộ file `main.wasm` và `scripts.js` mới nhất từ MB Bank:

```bash
npm run sync-wasm
```

Hoặc trích xuất ngoại tuyến từ file HAR:

```bash
node scripts/sync-wasm.mjs --from-har path/to/mb.har
```

---

## Hướng dẫn sử dụng

### 1. Dùng như SDK gọi theo yêu cầu (không polling ngầm)

```js
import { MbBankClient, formatMbDate } from './src/index.mjs';

const mb = new MbBankClient({
  username: process.env.MB_USERNAME,
  password: process.env.MB_PASSWORD,
  deviceId: process.env.MB_DEVICE_ID,
  timeoutMs: 15000,
});

try {
  const account = await mb.getAccountBalance(process.env.MB_ACCOUNT_NO);
  console.log('So du:', account.currentBalance, account.currency);

  const credits = await mb.getTransactions({
    accountNo: process.env.MB_ACCOUNT_NO,
    fromDate: formatMbDate(),
    toDate: formatMbDate(),
    type: 'credit',
  });

  for (const tx of credits) {
    console.log(tx.transactionDate, tx.amount, tx.refNo, tx.description);
  }
} finally {
  mb.close();
}
```

### 2. Nhận thông báo chuyển khoản tức thì cho loa đọc giọng nói (POS / Cửa hàng)

`TransferMonitor` với chế độ `balance-delta` chỉ gọi `getBalance` siêu nhẹ theo chu kỳ bạn cấu hình; ngay khi phát hiện số dư thay đổi sẽ kéo ngay giao dịch mới nhất và xuất sẵn chuỗi câu đọc tiếng Việt (`event.announcement`):

```js
import {
  MbBankClient,
  createTransferMonitor,
  createWebhookForwarder,
} from './src/index.mjs';

const mb = new MbBankClient({
  username: process.env.MB_USERNAME,
  password: process.env.MB_PASSWORD,
  deviceId: process.env.MB_DEVICE_ID,
});

const sendWebhook = createWebhookForwarder({
  url: 'https://pos.example.com/webhooks/mbbank',
  secret: process.env.WEBHOOK_SECRET,
});

const monitor = createTransferMonitor(mb, {
  accountNo: process.env.MB_ACCOUNT_NO,
  mode: 'balance-delta',
  intervalMs: 4000,
  jitterMs: 400,
  skipInitial: true,
  speechOptions: {
    prefix: 'Thanh toán thành công. Đã nhận',
    includeSender: false,
  },
});

monitor.on('credit', async (event) => {
  console.log('Nhan tien:', event.amount, event.refNo);
  console.log('Noi dung doc loa:', event.announcement);
  await sendWebhook(event);
});

monitor.on('paused', (err) => {
  console.error('Tam dung do loi xac thuc:', err.mbCode, err.message);
});

monitor.on('error', (err, state) => {
  console.error('Loi tam thoi:', err.message, 'streak:', state.failStreak);
});

monitor.start();

process.once('SIGINT', () => {
  monitor.stop();
  mb.close();
});
```

Khi cần kiểm tra ngay lập tức theo thao tác thu ngân hoặc nút bấm của khách hàng, gọi trực tiếp `await monitor.checkNow()`.

### 3. Đọc số tiền tiếng Việt và sinh mã VietQR ngoại tuyến

```js
import {
  buildVietQrPayload,
  buildVietQrImageUrl,
  formatPaymentAnnouncement,
  vndToVietnameseWords,
} from './src/index.mjs';

console.log(vndToVietnameseWords(125500));
console.log(formatPaymentAnnouncement({ amount: 150000 }));

const rawQr = buildVietQrPayload({
  accountNo: '105262',
  amount: 150000,
  description: 'BAN 05',
});

const qrImageUrl = buildVietQrImageUrl({
  accountNo: '105262',
  amount: 150000,
  description: 'BAN 05',
  accountName: 'CUA HANG ABC',
});
```

### 4. Tra cứu tên chủ tài khoản & gọi các endpoint MB Bank khác

```js
const lookup = await mb.inquiryAccountName({
  creditAccount: '0123456789',
  bankCode: 'MB',
});
console.log('Chu tai khoan:', lookup.benName, lookup.transferType);

const vcb = await mb.findBank('970436');
const cards = await mb.getCardList();
const savings = await mb.getSavingList();
const beneficiaries = await mb.getBeneficiaries({ type: 'TRANSFER' });
const favors = await mb.getFavorBeneficiaryList({ transactionType: 'TRANSFER', searchType: 'MOST' });
const bulk = await mb.getBulkPaymentStatus();
const ekyc = await mb.getBiometricStatus();
const custom = await mb.request('/api/retail_web/common/getCustInfo', {});
```

---

## Tham chiếu API

### `new MbBankClient(options)`

| Tùy chọn | Kiểu | Mặc định | Mô tả |
| --- | --- | --- | --- |
| `username` | `string` | `''` | Tên đăng nhập MB Internet Banking |
| `password` | `string` | `''` | Mật khẩu gốc hoặc chuỗi MD5 32 ký tự hex |
| `deviceId` | `string` | Tự sinh | Mã thiết bị cố định dạng `<hex8>-mbib-0000-0000-<ts>` |
| `fpr` | `string` | `''` | Chuỗi `ibAuthen2faString` nếu tài khoản cần định danh thiết bị |
| `timeoutMs` | `number` | `15000` | Thời gian chờ tối đa (ms) cho mỗi request |
| `idleRefreshMs` | `number` | `480000` | Chủ động làm mới phiên sau N ms rảnh, tự căn theo `maxInactiveInterval` (600s) từ MB (đặt `0` để chỉ đăng nhập lại khi MB báo hết phiên) |
| `maxCaptchaAttempts` | `number` | `4` | Số lần thử lại tối đa khi captcha không khớp (`GW283`) |
| `fetchFn` | `Function` | `globalThis.fetch` | Hàm `fetch` tùy chỉnh (dùng khi đi qua proxy hoặc gắn bộ đo) |
| `wasm` / `vision` | `object` | Tự tạo | Cho phép thay thế runtime WASM hoặc bộ giải captcha riêng |

### Phương thức của `MbBankClient`

| Nhóm | Phương thức |
| --- | --- |
| Phiên & bảo mật | `warmup(force?)`, `getServerTime(deviceId?, force?)`, `getCaptchaImage(deviceId?)`, `solveCaptcha(b64)`, `login(opts?)`, `getBiometricStatus()`, `checkConnection(opts?)`, `logout(opts?)`, `clearSession(clearCookies?)`, `close()` |
| Số dư & LSGD | `getBalance(opts?)`, `getAccountBalance(accountNo, opts?)`, `getSourceAccounts({ serviceCode? })`, `getTransactionHistory({ accountNo, fromDate?, toDate? })`, `getTransactions({ accountNo, fromDate?, toDate?, type? })`, `getCardTransactionHistory({ accountNo, fromDate?, toDate? })` |
| Tra cứu & thụ hưởng | `inquiryAccountName({ creditAccount, bankCode?, creditAccountType?, debitAccount?, remark? })`, `getBankList()`, `findBank(query)`, `getDomesticBankList()`, `getBeneficiaries({ type? })`, `getFavorBeneficiaryList({ transactionType?, searchType? })`, `getBulkPaymentStatus()` |
| Sản phẩm & thông tin | `getUserInfo()`, `getCustomerInfo()`, `getCardList()`, `getSavingList()`, `getInterestRate({ fn?, currency?, product? })`, `getLoanList()`, `getBalanceLoyalty()`, `getExchangeRate({ date? })` |
| Mở rộng | `request(path, payload?, opts?)` |

### Tùy chọn của `createTransferMonitor(client, options)`

| Tùy chọn | Mặc định | Mô tả |
| --- | --- | --- |
| `accountNo` | Bắt buộc | Số tài khoản cần theo dõi biến động |
| `mode` | `'balance-delta'` | `'balance-delta'` (kiểm tra số dư siêu nhẹ, chỉ gọi LSGD khi số dư đổi) hoặc `'history'` |
| `intervalMs` | `5000` | Khoảng cách giữa các nhịp kiểm tra (do người dùng toàn quyền cấu hình) |
| `jitterMs` | `500` | Độ trễ ngẫu nhiên (ms) tránh nhịp request đều tuyệt đối |
| `historySyncEvery` | `12` | Số nhịp `balance-delta` sẽ quét đối chiếu LSGD định kỳ một lần (phòng trường hợp 1 lệnh vào và 1 lệnh ra triệt tiêu số dư) |
| `lookbackDays` | `2` | Số ngày lùi lại để không lọt giao dịch vắt qua mốc `00:00` |
| `skipInitial` | `true` | Bỏ qua các giao dịch đã có sẵn trong ngày trước khi bật monitor |
| `dedupStore` | `null` | Đối tượng `{ has(id), add(id, tx) }` (hỗ trợ async) để lưu mã giao dịch vào Redis / SQLite / PostgreSQL, chống đọc lặp khi khởi động lại |
| `filter` | `null` | Hàm `(tx) => boolean` lọc trước khi phát sự kiện `credit` |
| `speechOptions` | `{}` | Tùy chỉnh câu đọc (`prefix`, `currencyWord`, `includeSender`, `includeDescription`, `template`) |

---

## Kiểm thử trực tiếp với API MB Bank

```bash
npm test
```

Bộ kiểm thử chạy trực tiếp trên `online.mbbank.com.vn` (`main.wasm`, warmup Akamai, `getServerTime`, 3 lượt `getCaptchaImage` + giải OpenCV/NumPy) cùng kiểm thử đọc số tiền tiếng Việt và EMVCo VietQR. Nếu cấu hình đủ `MB_USERNAME`, `MB_PASSWORD`, `MB_ACCOUNT_NO` trong `.env`, bộ test chạy thêm đăng nhập thật, `getAccountBalance`, `getTransactions`, kiểm chứng tự hồi phiên khi phiên bị hủy và `monitor.checkNow()`.

---

## Bảng mã lỗi MB Bank thường gặp

| Mã lỗi | Xử lý của thư viện | Nguyên nhân |
| --- | --- | --- |
| `ACTPROT_002` | Tự đồng bộ `getServerTime`, tải `main.wasm` mới và thử lại | Lệch đồng hồ `DFT` hoặc MB vừa cập nhật bản build WASM |
| `GW283` | Tự tải ảnh captcha mới và thử lại tối đa `maxCaptchaAttempts` lần | Mã captcha không khớp |
| `GW100` / `GW200` / `GW201` / `401` / `403` | Tự xóa cookie cũ và đăng nhập lại đơn luồng (không đá phiên chéo) | Phiên hết hạn (server `maxInactiveInterval` 600s), bị đăng nhập từ thiết bị khác hoặc cookie Akamai hết hạn |
| `GW17` / `GW18` / `GW21` / `GW59` | Ném lỗi `authFatal: true`; `TransferMonitor` tự phát `paused` và dừng | Sai mật khẩu, sai tài khoản hoặc tài khoản bị khóa |
| `GW912` / `GW913` / `GW925` | Ném lỗi `authFatal: true` | Yêu cầu xác thực thiết bị lạ hoặc SmartOTP |
| `GW999` / `GW1010` / `5xx` / timeout | Retry 1 lần, ném `retryable: true`; `TransferMonitor` tự giãn nhịp backoff | Hệ thống MB bảo trì hoặc lỗi đường truyền tạm thời |

---

## Lưu ý triển khai cho doanh nghiệp

- Luôn truyền `dedupStore` (Redis hoặc bảng SQL có khóa `UNIQUE(tx_id)`) cho `TransferMonitor` khi chạy production để không đọc lặp hoặc ghi có hai lần sau khi restart.
- Giữ cố định một `MB_DEVICE_ID` cho mỗi tài khoản ngân hàng và không đăng nhập song song cùng tài khoản trên nhiều máy chủ khác nhau để tránh MB đá phiên liên tục.
- Khi dùng chế độ `balance-delta`, chỉ gọi `getBalance` nhẹ cho tới khi số dư biến động rồi mới kéo LSGD, giúp giảm mạnh tải và hạn chế timeout so với việc gọi thẳng LSGD liên tục.
- Không commit file `.env` hoặc file `.har` chứa phiên thật lên kho mã nguồn công khai.

---

## Giấy phép

Phát hành theo giấy phép MIT. Xem chi tiết tại file `LICENSE`.
