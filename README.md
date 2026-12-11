# mbbank-lsgd-vision

Thư viện gọi API MB Bank Internet Banking (đăng nhập, kiểm tra số dư, lấy lịch sử giao dịch và gọi endpoint tùy chỉnh) chạy bằng Node.js và Python. Thư viện thực thi trực tiếp module mã hóa Go WASM của MB Bank trong `node:vm` và nhận diện captcha bằng thuật toán OpenCV + NumPy thuần (không dùng ONNX, PyTorch hay dịch vụ giải captcha bên thứ ba).

Thư viện chỉ cung cấp các hàm nghiệp vụ theo yêu cầu (on-demand). Không tự mở vòng lặp polling chạy ngầm — tần suất gọi, lịch chạy, lưu trữ và lọc giao dịch hoàn toàn do người dùng quyết định.

---

## Tổng quan kiến trúc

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
|  7. client.getBalance / getTransactionHistory / request(...)      |
+-------------------------------------------------------------------+
```

### Đặc điểm kỹ thuật

| Thành phần | Cơ chế | Ghi chú |
| --- | --- | --- |
| Mã hóa request (`dataEnc`) | Thực thi Go `main.wasm` + `scripts.js` trong sandbox `node:vm` (`window.bder`) | Tự tải mới khi MB cập nhật bản build hoặc chạy `npm run sync-wasm`, không dùng trình duyệt headless |
| Đồng bộ thời gian (`DFT`) | Tính độ lệch giây `Number(timeStamp) - Math.floor(Date.now() / 1000)` từ `getServerTime` | Tránh lỗi giải mã `ACTPROT_002` khi đồng hồ máy chủ lệch so với MB |
| Giải captcha ảnh | Python worker chạy qua `stdin/stdout` JSON-lines với OpenCV + NumPy | Tốc độ ~3-5 ms cho ảnh tách rời, tự khởi động lại nếu tiến trình con lỗi |
| Phục hồi phiên tự động | Tự xóa cookie cũ và đăng nhập lại đơn luồng khi gặp `GW100` / `GW200` / `GW201` / `401` / `403` | Chống đá phiên chéo khi có nhiều request chạy song song |
| An toàn tài khoản | Phân tách lỗi xác thực cứng (`authFatal: true`) và lỗi mạng/bảo trì (`retryable: true`) | Không tự vòng lặp khi sai mật khẩu hoặc yêu cầu OTP |
| Phụ thuộc Node.js | Không dùng package bên thứ ba (`dependencies` rỗng) | Dùng hoàn toàn API chuẩn của Node.js >= 20 (`fetch`, `node:vm`, `node:crypto`) |

---

## Cấu trúc thư mục

```text
mbbank-lsgd-vision/
├── src/
│   ├── index.mjs           Điểm xuất thư viện
│   ├── client.mjs          MbBankClient và các hàm tiện ích định dạng/parse
│   ├── wasm.mjs            Sandbox node:vm nạp Go main.wasm và gọi window.bder
│   └── vision.mjs          Cầu nối tiến trình Python qua stdio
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

## Thuật toán Vision (OpenCV + NumPy)

Ảnh captcha MB Bank có kích thước `160x50` pixel, gồm khung viền đen `1px`, các hình chữ nhật nhiễu màu sáng và 6 ký tự xoay nhẹ trong khoảng `+-16` độ. Bộ giải trong `vision/mb-captcha.py` xử lý qua 4 bước:

1. **Lọc nhiễu miền độ sáng và độ bão hòa màu**: Cắt viền `1px` ngoài cùng, tách mặt nạ chữ đen theo ngưỡng `luminance < 48` kết hợp `chroma < 35`.
2. **Gom cụm thành phần liên thông và hợp dấu**: Chạy `cv2.connectedComponentsWithStats`, hợp nhất dấu chấm của `i`, `j` vào thân tương ứng theo độ chồng lấn trục hoành.
3. **Tách ký tự dính bằng cắt khe nghiêng có dẫn hướng nhận diện**: Khi các ký tự chạm nhau thành một khối lớn (ví dụ `MMU`, `QM`, `VH`), tìm tập đường cắt nghiêng quanh thung lũng mật độ cột để tối đa hóa tổng điểm nhận diện.
4. **Phân loại đa đặc trưng kết hợp hình học bất biến góc quay**: Chuẩn hóa từng ký tự về `32x32`, trích vector cường độ kèm biên Gaussian (`cv2.GaussianBlur`), đối chiếu cosine với tập mẫu xoay `-16..+16` độ của `DejaVuSans-Bold`, cộng điểm khớp số lỗ kín (`cv2.RETR_CCOMP`), tỷ lệ chiều cao hoa/thường và độ đối xứng lật ngang để tách `D` với `O`/`0`.

---

## Yêu cầu hệ thống

- Node.js `>= 20.0.0` (khuyến nghị `22.x`)
- Python `>= 3.10`
- Các thư viện Python trong `requirements.txt` (`opencv-python`, `numpy`, `Pillow`)

---

## Cài đặt

### Bước 1: Clone mã nguồn

```bash
git clone https://github.com/justcallNckx/mbbank-lsgd-vision.git
cd mbbank-lsgd-vision
```

### Bước 2: Cài thư viện Python cho Vision

```bash
python -m venv .venv
```

Kích hoạt môi trường ảo và cài gói:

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

### Bước 3: Đồng bộ file WASM của MB Bank

```bash
npm run sync-wasm
```

Hoặc trích từ file HAR đã thu sẵn:

```bash
node scripts/sync-wasm.mjs --from-har path/to/mb.har
```

### Bước 4: Cấu hình biến môi trường (tùy chọn)

```bash
cp .env.example .env
```

---

## Cách sử dụng

Khởi tạo một đối tượng `MbBankClient` với thông tin tài khoản, sau đó gọi trực tiếp các phương thức cần dùng:

```js
import { MbBankClient, formatMbDate, parseMbAmount } from './src/index.mjs';

const mb = new MbBankClient({
  username: process.env.MB_USERNAME,
  password: process.env.MB_PASSWORD,
  deviceId: process.env.MB_DEVICE_ID,
  fpr: process.env.MB_FPR,
  timeoutMs: 15000,
});

try {
  const balance = await mb.getBalance();
  console.log('Danh sach tai khoan:', balance.acct_list);

  const transactions = await mb.getTransactionHistory({
    accountNo: process.env.MB_ACCOUNT_NO,
    fromDate: new Date(Date.now() - 86400_000),
    toDate: new Date(),
  });

  for (const tx of transactions) {
    const credit = parseMbAmount(tx.creditAmount);
    if (credit > 0) {
      console.log(tx.transactionDate, credit, tx.refNo, tx.description);
    }
  }
} finally {
  mb.close();
}
```

### Gọi endpoint MB Bank tùy chỉnh

Dùng `mb.request(path, payload)` để gọi bất kỳ API POST nào khác của `online.mbbank.com.vn` mà vẫn tái sử dụng `sessionId`, cookie jar, `refNo` và cơ chế tự đăng nhập lại khi phiên hết hạn:

```js
const data = await mb.request('/api/retail-accountms/accountms/getBalance', {});
```

---

## Tham chiếu API

### `new MbBankClient(options)`

| Tùy chọn | Kiểu | Mặc định | Mô tả |
| --- | --- | --- | --- |
| `username` | `string` | `''` | Tên đăng nhập MB Internet Banking (có thể truyền riêng khi gọi hàm) |
| `password` | `string` | `''` | Mật khẩu dạng plain text hoặc chuỗi MD5 32 ký tự hex |
| `deviceId` | `string` | Tự sinh | Mã thiết bị cố định dạng `<hex8>-mbib-0000-0000-<ts>` |
| `fpr` | `string` | `''` | Chuỗi `ibAuthen2faString` nếu tài khoản cần định danh thiết bị |
| `timeoutMs` | `number` | `15000` | Thời gian chờ tối đa (ms) cho mỗi HTTP request |
| `idleRefreshMs` | `number` | `780000` | Tự làm mới phiên sau N ms rảnh (đặt `0` để chỉ đăng nhập lại khi MB báo hết phiên) |
| `maxCaptchaAttempts` | `number` | `4` | Số lần thử tối đa khi captcha bị từ chối (`GW283`) |
| `fetchFn` | `Function` | `globalThis.fetch` | Hàm `fetch` tùy chỉnh (dùng khi cần gắn proxy hoặc logger) |
| `wasm` | `object` | Tự tạo | Instance từ `createMbWasmEncryptor()` |
| `vision` | `object` | Tự tạo | Instance từ `createMbVisionSolver()` hoặc bộ giải captcha tùy chỉnh |

### Các phương thức chính

| Phương thức | Mô tả |
| --- | --- |
| `warmup(force?)` | Tải trang `/pl/login` và script `/akam` để khởi tạo cookie jar |
| `getServerTime(deviceId?, force?)` | Lấy mốc thời gian máy chủ MB và tính độ lệch `DFT` |
| `getCaptchaImage(deviceId?)` | Lấy chuỗi PNG base64 captcha mới |
| `solveCaptcha(imageBase64)` | Giải ảnh captcha bằng bộ OpenCV + NumPy |
| `login(opts?)` | Đăng nhập và lưu `sessionId` vào client |
| `getBalance(opts?)` | Trả về dữ liệu số dư và danh sách tài khoản |
| `getTransactionHistory({ accountNo, fromDate?, toDate? })` | Trả về mảng `transactionHistoryList` (`fromDate`/`toDate` nhận `Date`, timestamp hoặc `'DD/MM/YYYY'`) |
| `request(path, payload?, opts?)` | Gọi POST có xác thực tới endpoint bất kỳ trên `online.mbbank.com.vn` |
| `clearSession(clearCookies?)` | Xóa `sessionId` và cookie đang lưu trong bộ nhớ |
| `close()` | Dừng tiến trình Python vision khi không còn dùng client |

### Hàm tiện ích

- `formatMbDate(input?)`: Định dạng `Date` hoặc timestamp sang `'DD/MM/YYYY'` theo múi giờ `UTC+7`.
- `parseMbTxTime(str, fallbackMs?)`: Chuyển chuỗi thời gian giao dịch của MB sang epoch ms.
- `parseMbAmount(raw)`: Chuẩn hóa số tiền dạng chuỗi (kể cả có dấu phẩy) sang số nguyên.
- `md5Hex(text)`, `generateMbDeviceId()`, `makeMbRefNo(userId?)`, `formatMbTimestamp()`.

---

## Kiểm thử trực tiếp với API MB Bank

Chạy bộ test gọi thẳng API thật của MB Bank (`main.wasm`, warmup Akamai, `getServerTime`, `getCaptchaImage` + giải OpenCV/NumPy; nếu có `MB_USERNAME`, `MB_PASSWORD`, `MB_ACCOUNT_NO` trong `.env` sẽ chạy thêm `doLogin`, `getTransactionHistory`, `getBalance` và kiểm chứng tự đăng nhập lại khi phiên hết hạn):

```bash
npm test
```

---

## Dựng lại tập mẫu Vision (tùy chọn)

Kho mã nguồn đã đính kèm sẵn `vision/mb-templates.npz`. Nếu muốn tạo lại trên máy đích sau khi cài font `DejaVuSans-Bold`:

```bash
npm run build-templates
```

Chạy thử trực tiếp trên file PNG captcha từ dòng lệnh:

```bash
python vision/mb-captcha.py path/to/captcha.png
```

---

## Bảng mã lỗi MB Bank thường gặp

| Mã lỗi | Thuộc tính lỗi | Nguyên nhân và xử lý của thư viện |
| --- | --- | --- |
| `ACTPROT_002` | Tự xử lý | Server không giải mã được `dataEnc` do lệch `DFT` hoặc `main.wasm` đổi bản build; tự đồng bộ lại `getServerTime`, tải `main.wasm` mới và thử lại |
| `GW283` | Tự xử lý | Captcha không khớp; tự tải ảnh mới và thử lại tối đa `maxCaptchaAttempts` lần |
| `GW100` / `GW200` / `GW201` / `401` / `403` | Tự xử lý | Phiên hết hạn, bị đá phiên do đăng nhập nơi khác hoặc cookie hết hạn; tự xóa cookie cũ và đăng nhập lại một lần theo khóa đơn luồng |
| `GW17` / `GW18` / `GW21` / `GW59` | `authFatal: true` | Sai thông tin đăng nhập, tài khoản bị khóa hoặc chưa bật Internet Banking; ném lỗi ngay để ứng dụng phía trên xử lý |
| `GW912` / `GW913` / `GW925` | `authFatal: true` | Yêu cầu xác thực thiết bị lạ hoặc SmartOTP; dùng cố định `deviceId` kèm `fpr` |
| `GW999` / `GW1010` / `5xx` / timeout | `retryable: true` | Hệ thống MB bảo trì hoặc lỗi mạng tạm thời; thử lại 1 lần rồi ném lỗi để ứng dụng tự quyết định lịch gọi tiếp theo |

---

## Lưu ý bảo mật

- Không commit file `.env`, file `.har` có chứa cookie phiên hoặc thông tin tài khoản thật lên kho công khai.
- Giữ cố định một `MB_DEVICE_ID` cho mỗi môi trường chạy để tránh phát sinh cảnh báo thiết bị lạ.
- Tự đặt giãn cách hợp lý giữa các lần gọi (tránh spam request liên tục gây timeout hoặc bị Akamai chặn tạm thời).
- Chỉ sử dụng mã nguồn này trên tài khoản ngân hàng thuộc quyền sở hữu hợp pháp của bạn.

---

## Giấy phép

Phát hành theo giấy phép MIT. Xem chi tiết tại file `LICENSE`.
