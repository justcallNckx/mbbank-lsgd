# mbbank-lsgd-vision

Công cụ kiểm tra lịch sử giao dịch (LSGD) MB Bank Internet Banking chạy bằng Node.js và Python, kết hợp thực thi trực tiếp module mã hóa Go WASM của MB Bank trong `node:vm` và bộ nhận diện captcha bằng thuật toán thị giác máy tính thuần OpenCV + NumPy (không dùng ONNX, PyTorch hay dịch vụ giải captcha bên thứ ba).

---

## Tổng quan kiến trúc

Dự án tách bạch hai lớp xử lý để giữ tốc độ phản hồi thấp, dễ bảo trì và không phụ thuộc trình duyệt headless:

```text
+-------------------------------------------------------------------+
|                        Node.js Runtime                            |
|                                                                   |
|  1. Warmup /pl/login + /akam          ->  Cookie Jar              |
|  2. POST getServerTime                ->  DFT = serverTs - local  |
|  3. POST getCaptchaImage              ->  PNG Base64 (160x50)     |
|  4. Bridge stdio (src/vision.mjs)     <-> vision/mb-captcha.py    |
|  5. MD5(password) + main.wasm (bder)  ->  { dataEnc }             |
|  6. POST /internetbanking/v2.0/doLogin->  sessionId               |
|  7. POST get-account-transaction-hist ->  transactionHistoryList  |
+-------------------------------------------------------------------+
```

### Đặc điểm kỹ thuật chính

| Thành phần | Cơ chế | Ghi chú |
| --- | --- | --- |
| Mã hóa request (`dataEnc`) | Thực thi Go `main.wasm` + `scripts.js` trong sandbox `node:vm` (`window.bder`) | Tự đồng bộ bản build mới qua `npm run sync-wasm`, không dùng Puppeteer/Playwright |
| Đồng bộ thời gian (`DFT`) | Tính độ lệch giây `Number(timeStamp) - Math.floor(Date.now() / 1000)` từ `getServerTime` | Tránh lỗi giải mã `ACTPROT_002` khi đồng hồ máy chủ lệch so với MB |
| Giải captcha ảnh | Python worker chạy bền qua `stdin/stdout` JSON-lines với OpenCV + NumPy | Tốc độ ~3-5 ms cho ảnh tách rời, không tốn phí API và không nạp trọng số mạng nơ-ron |
| An toàn tài khoản | Tự retry tối đa 4 lần khi gặp `GW283`, tự tải mới `main.wasm` khi gặp `ACTPROT_002`, backoff khi MB bảo trì (`5xx`/`GW999`), và chỉ ngắt cứng khi gặp lỗi xác thực (`GW17`, `GW18`, `GW21`, `GW59`, OTP) | Ngăn vòng lặp đăng nhập sai gây khóa tài khoản mà không tắt nhầm khi mạng chập chờn |
| Duy trì phiên | Chủ động làm mới phiên sau 13 phút rảnh (dưới ngưỡng 1000 giây của MB), khóa đơn luồng chống đá phiên chéo khi nhiều request đồng thời hết hạn, và hỗ trợ `startKeepAlive()` | Tránh hiện tượng bị out phiên đột ngột trong quá trình polling dài hạn |
| Phụ thuộc Node.js | Không dùng package bên thứ ba (`dependencies` rỗng) | Sử dụng hoàn toàn API chuẩn của Node.js >= 20 (`fetch`, `node:vm`, `node:crypto`) |

---

## Cấu trúc thư mục

```text
mbbank-lsgd-vision/
├── src/
│   ├── index.mjs           Điểm xuất thư viện dùng chung
│   ├── client.mjs          MbBankClient, cookie jar, login, LSGD, getBalance và watcher
│   ├── wasm.mjs            Sandbox node:vm nạp Go main.wasm và gọi window.bder
│   └── vision.mjs          Cầu nối tiến trình Python bền vững qua stdio
├── vision/
│   ├── mb-captcha.py       Thuật toán lọc nhiễu, tách ký tự dính và chấm điểm OpenCV + NumPy
│   └── mb-templates.npz    Tập vector đặc trưng dựng sẵn từ font DejaVuSans-Bold
├── scripts/
│   └── sync-wasm.mjs       Tải mới scripts.js + main.wasm từ MB hoặc trích từ file HAR
├── test/
│   └── suite.test.mjs      Bộ kiểm thử tự động cho helper, vision và luồng client
├── .env.example            Mẫu biến môi trường
├── requirements.txt        Thư viện Python cần thiết
└── package.json
```

---

## Thuật toán Vision (OpenCV + NumPy)

Ảnh captcha MB Bank có kích thước `160x50` pixel, gồm khung viền đen `1px`, các hình chữ nhật nhiễu đường mảnh màu sáng và 6 ký tự xoay nhẹ trong khoảng `+-16` độ. Bộ giải trong `vision/mb-captcha.py` xử lý qua 4 bước tuần tự:

1. **Lọc nhiễu miền độ sáng và độ bão hòa màu**: Cắt viền `1px` ngoài cùng, tách mặt nạ chữ đen thuần theo ngưỡng `luminance < 48` kết hợp `chroma < 35`. Các đường khung nhiễu có độ sáng tối thiểu cao hơn nhiều nên bị triệt tiêu hoàn toàn mà không làm mòn nét chữ.
2. **Gom cụm thành phần liên thông và hợp dấu**: Chạy `cv2.connectedComponentsWithStats`, hợp nhất phần dấu chấm phía trên các ký tự như `i`, `j` vào thân dọc tương ứng dựa trên độ chồng lấn trục hoành.
3. **Tách ký tự dính bằng cắt khe nghiêng có dẫn hướng nhận diện**: Khi các chữ rộng chạm nhau thành một khối lớn (ví dụ cụm 2 hoặc 3 chữ như `MMU`, `QM`, `VH`), thuật toán tìm tập đường cắt thẳng có độ nghiêng `-0.18..+0.18` quanh các thung lũng mật độ cột và chọn tổ hợp lát cắt tối đa hóa tổng điểm nhận diện.
4. **Phân loại đa đặc trưng kết hợp hình học bất biến góc quay**: Chuẩn hóa từng ký tự về khung `32x32`, trích vector cường độ không gian kèm đường biên làm mịn Gaussian (`cv2.GaussianBlur`), đối chiếu cosine với tập mẫu xoay `-16..+16` độ của `DejaVuSans-Bold`, cộng điểm khớp số lỗ kín từ cây contour (`cv2.RETR_CCOMP`), chiều cao x-height cho các cặp hoa/thường và độ đối xứng lật ngang (`IoU` sau khử xoay) để tách triệt để cặp dễ nhầm như `D` và `O`/`0`.

---

## Yêu cầu hệ thống

- Node.js phiên bản `>= 20.0.0` (khuyến nghị `22.x`)
- Python phiên bản `>= 3.10`
- Các thư viện Python liệt kê trong `requirements.txt` (`opencv-python`, `numpy`, `Pillow`)

---

## Cài đặt

### Bước 1: Clone mã nguồn

```bash
git clone https://github.com/justcallNckx/mbbank-lsgd-vision.git
cd mbbank-lsgd-vision
```

### Bước 2: Cài thư viện Python cho Vision

Khuyến nghị tạo môi trường ảo riêng:

```bash
python -m venv .venv
```

Kích hoạt môi trường ảo và cài đặt gói:

- Trên Windows PowerShell:
  ```powershell
  .\.venv\Scripts\Activate.ps1
  pip install -r requirements.txt
  ```
- Trên Linux / macOS:
  ```bash
  source .venv/bin/activate
  pip install -r requirements.txt
  ```

### Bước 3: Đồng bộ file WASM của MB Bank

Tải trực tiếp `scripts.js` và `main.wasm` mới nhất vào thư mục `assets/` (thư mục này đã được đưa vào `.gitignore`):

```bash
npm run sync-wasm
```

Hoặc trích xuất ngoại tuyến từ file HAR đã thu sẵn trên trình duyệt:

```bash
node scripts/sync-wasm.mjs --from-har path/to/mb.har
```

### Bước 4: Cấu hình biến môi trường (tùy chọn)

Sao chép file mẫu và điền thông tin tài khoản vào `.env`:

```bash
cp .env.example .env
```

---

## Kiểm thử trực tiếp với API MB Bank

Chạy bộ test gọi thẳng API thật của MB Bank (`main.wasm`, warmup Akamai, `getServerTime`, `getCaptchaImage` + giải OpenCV/NumPy; nếu có `MB_USERNAME`, `MB_PASSWORD`, `MB_ACCOUNT_NO` trong `.env` sẽ chạy luôn `doLogin`, LSGD, `getBalance` và kiểm chứng tự đăng nhập lại khi phiên hết hạn):

```bash
npm test
```

---

## Tích hợp dạng thư viện

### Đọc LSGD theo yêu cầu

```js
import { MbBankClient, formatMbDate } from './src/index.mjs';

const client = new MbBankClient({
  deviceId: process.env.MB_DEVICE_ID,
});

try {
  const today = formatMbDate();
  const transactions = await client.getTransactionHistory({
    username: process.env.MB_USERNAME,
    password: process.env.MB_PASSWORD,
    accountNo: process.env.MB_ACCOUNT_NO,
    fromDate: today,
    toDate: today,
  });

  for (const tx of transactions) {
    if (Number(tx.creditAmount) > 0) {
      console.log(tx.transactionDate, tx.creditAmount, tx.description);
    }
  }
} finally {
  client.close();
}
```

### Theo dõi giao dịch tự động (Polling Watcher)

```js
import { MbBankClient } from './src/index.mjs';

const client = new MbBankClient({
  deviceId: process.env.MB_DEVICE_ID,
});

const watcher = client.watchTransfers({
  username: process.env.MB_USERNAME,
  password: process.env.MB_PASSWORD,
  accountNo: process.env.MB_ACCOUNT_NO,
  intervalMs: 15000,
  matchPattern: /NS[A-F0-9]{10}/gi,
  onCredit: async (tx) => {
    console.log('Nhan tien:', tx.amountVnd, tx.references, tx.refNo);
  },
  onError: (err, state) => {
    console.error('Loi dong bo:', err.message, 'tam dung:', state.paused);
  },
});

process.once('SIGINT', () => {
  watcher.stop();
  client.close();
});
```

---

## Dựng lại tập mẫu Vision (tùy chọn)

Kho mã nguồn đã đính kèm sẵn `vision/mb-templates.npz`. Nếu muốn tạo lại trên máy đích sau khi cài font `DejaVuSans-Bold`:

```bash
npm run build-templates
```

Để kiểm tra trực tiếp một hoặc nhiều ảnh captcha PNG từ dòng lệnh:

```bash
python vision/mb-captcha.py path/to/captcha.png
```

---

## Bảng mã lỗi MB Bank thường gặp

| Mã lỗi | Nguyên nhân | Cách xử lý |
| --- | --- | --- |
| `ACTPROT_002` | Server không giải mã được `dataEnc` do lệch `DFT` hoặc `main.wasm` vừa cập nhật | Client tự đồng bộ lại `getServerTime`, tải mới `main.wasm` (giới hạn 60s/lần) và thử lại một lần |
| `GW283` | Mã captcha không khớp | Client tự động tải ảnh mới và thử lại tối đa 4 lần |
| `GW17` / `GW18` / `GW21` / `GW59` | Sai thông tin đăng nhập, tài khoản bị khóa hoặc chưa kích hoạt Internet Banking | Kiểm tra lại tài khoản web và dấu nháy đơn trong shell; client ngắt cứng (`authFatal: true`) để tránh khóa tài khoản |
| `GW912` / `GW913` / `GW925` | MB yêu cầu xác thực thiết bị lạ hoặc SmartOTP | Đăng nhập trên trình duyệt để tin cậy thiết bị hoặc truyền cố định `MB_DEVICE_ID` kèm `MB_FPR` |
| `GW100` / `GW200` / `GW201` / `401` / `403` | Phiên hết hạn (idle > 1000s), bị đá phiên do đăng nhập nơi khác hoặc cookie Akamai hết hạn | Client xóa sạch cookie cũ, warmup lại và đăng nhập lại một lần theo cơ chế khóa đơn luồng |
| `GW999` / `GW1010` / `5xx` / timeout | Hệ thống MB bảo trì hoặc lỗi mạng tạm thời | Watcher không ngắt cứng, tự giãn nhịp exponential backoff (15s đến 300s) cho tới khi MB hồi phục |

---

## Lưu ý bảo mật

- Không commit file `.env`, file `.har` có chứa cookie phiên hoặc thông tin tài khoản thật lên kho công khai.
- Giữ cố định một `MB_DEVICE_ID` cho mỗi môi trường chạy để tránh phát sinh cảnh báo đăng nhập từ thiết bị lạ.
- Khi dùng cho mục đích đối soát đơn hàng thực tế, luôn lưu khóa giao dịch (`txKey` / `refNo`) có ràng buộc `UNIQUE` trong cơ sở dữ liệu và đối chiếu chặt chẽ cả mã nội dung chuyển khoản, số tiền thực nhận lẫn mốc thời gian tạo đơn.
- Chỉ sử dụng mã nguồn này trên tài khoản ngân hàng thuộc quyền sở hữu hợp pháp của bạn.

---

## Giấy phép

Phát hành theo giấy phép MIT. Xem chi tiết tại file `LICENSE`.
