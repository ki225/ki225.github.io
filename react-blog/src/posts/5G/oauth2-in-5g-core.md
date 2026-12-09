---
title: 從 API 授權到 5G 核心網：OAuth 2.0 原理與 free5GC 實作
date: 2026-11-15 12:00:00
tags: [5g, OAuth, security, free5GC]
---

## 前言

我們對於授權最常見的理解，就是使用帳號密碼，當我們把正確的帳號名稱跟密碼輸入在登入的頁面後，就被那個網站授權使用網頁的功能以及"這個帳戶的資訊"。

但把簡單的雙方權限問題擴大成多方授權的關係來看，就會有一些越權的問題。假設我想把 Google 雲端相簿的照片，找一家沖印網站製作相片書，網站提供「從雲端相簿匯入」的功能，但要使用者把雲端相簿帳號與密碼交給沖印網站，由網站代為登入、下載照片。仔細想想，只是想印照片，為什麼對方需要拿到能登入整個相簿的密碼？如果這組帳密也能刪除照片、修改帳號設定，沖印網站取得的能力就超過了實際需求。

我們真正需要的只是允許沖印網站讀取照片，要如何讓雲端相簿服務提供有權限限制的服務呢?這就是 OAuth 要處理的授權問題。因為有了 OAuth，我們可以請雲端相簿發出一份有範圍、有期限的存取授權給第三方使用者，在這個情境也就是沖印網站，沖印網站拿這份授權呼叫 API，不必知道使用者的密碼。

## OAuth 如何把授權帶進 API？

### 從故事裡找出四個角色

在前面的情境中，我有權決定誰可以讀取照片，是 Resource Owner。沖印網站是想使用照片的 Client；相簿 API 是提供照片的 Resource Server；負責確認授權並核發 token 的部分，則是 Authorization Server。

Authorization Server 和 Resource Server 可以由同一家服務提供，但兩者的工作不同。一個決定要發出什麼授權，另一個在收到 API 請求時，決定這份授權是否適用。

| OAuth 角色 | 相簿故事中的對應 | 工作 |
| --- | --- | --- |
| Resource Owner | 我 | 決定是否授權照片存取 |
| Client | 沖印網站 | 取得授權後呼叫 API |
| Authorization Server | 相簿服務的授權系統 | 核發 access token |
| Resource Server | 相簿 API | 驗證授權並提供照片 |

下面用 Authorization Code Grant 畫出簡化流程。Authorization code 是交換 token 的短期憑據，和最後用來呼叫 API 的 access token 不同。[RFC 6749 §4.1](https://www.rfc-editor.org/rfc/rfc6749.html#section-4.1)

```mermaid
sequenceDiagram
    actor U as 我的瀏覽器
    participant C as 沖印網站
    participant A as 相簿授權系統
    participant R as 相簿 API

    U->>C: 選擇匯入雲端照片
    C-->>U: 導向相簿授權頁面
    U->>A: 登入並同意授權範圍
    A-->>U: 重新導向網站的 callback URI，附 code
    U->>C: 帶回 authorization code
    C->>A: 以 code 交換 access token
    A-->>C: Access token
    C->>R: 讀取照片，附 access token
    R->>R: 驗證 token 與存取範圍
    R-->>C: 回傳允許讀取的照片
```

圖中只保留授權的主要往返，實際網站還要處理 redirect URI、PKCE 與請求關聯等保護。現代 OAuth 部署應一併參考 [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html)，不能把簡化圖直接當成完整的安全實作。

### 沒有人坐在螢幕前時，誰來按同意？

把情境換成沖印網站的後台：訂單服務需要呼叫庫存服務，確認相紙是否足夠。這次是兩個服務之間的通訊，訂單服務使用自己的身分取得權限，不需要我每次按同意。

這種情況可以使用 Client Credentials Grant。授權系統先根據預先建立的信任與政策確認 client，再發給它能使用的 access token。這也是後面 5G NF 間通訊要使用的模式。[RFC 6749 §4.4](https://www.rfc-editor.org/rfc/rfc6749.html#section-4.4)

```mermaid
sequenceDiagram
    participant C as 訂單服務
    participant A as 授權系統
    participant R as 庫存 API

    C->>A: 驗證 client 身分，申請讀取庫存的權限
    A->>A: 檢查此 client 的授權政策
    A-->>C: Access token
    C->>R: 查詢庫存，附 access token
    R->>R: 驗證授權
    R-->>C: 庫存資料
```

兩個情境的差別在於授權來源：沖印照片涉及使用者委派權限；訂單服務則依自己已獲准的權限使用服務。OAuth 並不是每次都會出現登入畫面。

### Token 到底裝了什麼？

OAuth 定義取得與使用授權的流程，並不要求所有 access token 都必須採用 JWT。有些 token 對 client 來說只是一段無法解讀的字串；JWT 則能以結構化的 claims 描述授權資訊。[RFC 6749 §1.4](https://www.rfc-editor.org/rfc/rfc6749.html#section-1.4)

下面是一份示意 payload，時間與名稱只是用來解釋欄位，不是可以直接使用的 token：

```json
{
  "iss": "https://auth.example.test",
  "sub": "order-service",
  "aud": "inventory-api",
  "scope": "inventory.read",
  "exp": 1893456000
}
```

`iss` 表示發行者，`sub` 表示這份 claims 的主體，`aud` 表示預期的接收對象，`exp` 是到期時間；這個例子的 `scope` 則描述可使用的功能。`iss`、`sub`、`aud`、`exp` 是 JWT 的 registered claims，`scope` 在此用來承載授權範圍。[RFC 7519 §4](https://www.rfc-editor.org/rfc/rfc7519.html#section-4)

JWT 可以搭配 JWS 簽章，讓接收端確認內容是否遭到修改，以及簽章是否能由信任的金鑰驗證。簽章本身不會隱藏 payload，所以「解碼看得到」很正常；「看得到內容」也不等於「已驗證可信」。[RFC 7515 §3](https://www.rfc-editor.org/rfc/rfc7515.html#section-3)

使用 Bearer token 呼叫 API 時，常見的 HTTP header 長這樣：

```http
Authorization: Bearer <access-token>
```

Bearer 的特性是持有者可用它提出請求，不會僅因 token 中寫了某個 `sub`，就自動證明現在送出請求的人是那個主體。因此 token 不能隨意記錄到 log，也需要在傳輸與儲存時受到保護。[RFC 6750 §1、§5](https://www.rfc-editor.org/rfc/rfc6750.html)

接收端驗證時也不能只看簽章。假設庫存 API 收到一份簽章正確、卻只授權讀取帳單的 token，它仍然不應接受。到期時間、接收對象與所需權限，都會影響最後的決定。

## 沒有 OAuth 時，5G 如何驗證請求？

把話題帶回行動網路，首先要分清楚「驗證誰」。手機接入網路時的 UE 認證，和 AMF 呼叫 AUSF 時的 NF 身分驗證，是兩個層次。

5G-AKA 與 EAP-AKA′ 處理 UE 與網路的認證及相關金鑰建立。AMF 請求 AUSF 協助執行這些程序時，AUSF 還需要判斷這個 API 請求的來源與權限。即使 AMF 通過 OAuth 驗證，也只代表 API 授權檢查通過，UE 的認證程序仍然要繼續執行。

這裡的「沒有 OAuth」指未採用 token-based authorization 的部署方式，不是說 5G 一開始沒有任何安全保護，後來才全部改用 OAuth。R17 同時描述身分驗證、靜態授權與 OAuth 授權，部署需要依適用情境組合這些機制。[TS 33.501 R17 §6.1、§13](https://www.etsi.org/deliver/etsi_ts/133500_133599/133501/17.14.00_60/ts_133501v171400p.pdf)

### 先確認連線對方，再判斷是否允許存取

以採用 mTLS 的部署為例，兩個 NF 建立連線時會驗證彼此的憑證與對應的身分資訊。接收端不只收到一張憑證，還要驗證信任鏈，並透過握手確認對方能使用相應私鑰。憑證與私鑰各自的角色，可以延續到先前介紹的 PKI 與 TLS 概念。

確認身分之後，服務端仍要依授權政策判斷這個 NF 能否使用某個服務。mTLS 協助確認通訊對象；服務的使用權限需要另外決定。R17 也考慮由其他方式提供網路安全的部署，不能把每種情境都簡化成必須經過完全相同的 TLS 流程。[TS 33.501 R17 §13.1、§13.3](https://www.etsi.org/deliver/etsi_ts/133500_133599/133501/17.14.00_60/ts_133501v171400p.pdf)

```mermaid
sequenceDiagram
    participant C as NF Consumer
    participant P as NF Producer

    C->>P: 建立連線
    Note over C,P: 此例採 mTLS，驗證雙方憑證與身分
    C->>P: API request
    P->>P: 依已確認的身分與本地政策判斷
    alt 允許
        P-->>C: 處理結果
    else 不允許
        P-->>C: 拒絕請求
    end
```

如果網路中的 NF 與服務逐漸增加，營運端需要持續管理誰可以呼叫誰、哪些資源需要額外限制，以及設定更新後何時生效。加入 OAuth 後，可以讓 NRF 核發有期限與範圍的授權，由 producer 在服務請求到達時驗證。原有的身分驗證與通訊保護仍然有各自的工作。

## 5G 如何安排 OAuth 的角色？

回到前面一般 API 的三個服務角色，在 5G 中，NRF 擔任 Authorization Server，NF Service Consumer 是 client，NF Service Producer 是 resource server。[TS 33.501 R17 §13.4.1.1.1](https://www.etsi.org/deliver/etsi_ts/133500_133599/133501/17.14.00_60/ts_133501v171400p.pdf)

假設 AMF 要呼叫 AUSF 的 `nausf-auth`，AMF 就是 consumer，AUSF 是 producer。當 AUSF 接著呼叫 UDM 的 `nudm-ueau` 時，AUSF 又變成 consumer。角色是相對於某次服務呼叫而言，並不固定綁在 NF 名稱上。

### 先讓 NRF 知道服務與政策

在 free5GC 的這條流程中，AUSF 註冊 NFProfile 時會填入自己提供的服務，以及服務允許的 consumer NF types。以 `nausf-auth` 為例，目前的政策包含 AMF 與 UDM；NRF 核發 token 時會使用這些資訊做判斷。[AUSF service policy](https://github.com/free5gc/ausf/blob/fa367119a4a24e5beda9b9049b18c47645f81745/internal/context/service_policy.go)

`AllowedNfTypes` 可以理解為「這個服務允許哪些類型的 NF 使用」。它不是請求者的身分證明，也不是接收端的 JWT 驗簽函數。NRF 必須先有可信的 consumer 身分，這份政策才有意義。

### 從 AMF 申請授權，到 AUSF 處理請求

以下假設 AMF 已選好 AUSF，而且服務啟用了 OAuth。圖中省略 discovery、token 快取與後續 UE 認證往返，先看一次服務呼叫。

```mermaid
sequenceDiagram
    participant C as AMF
    participant N as NRF
    participant P as AUSF

    P->>N: 註冊 NFProfile 與服務政策
    C->>N: 申請 token，scope=nausf-auth<br/>target=選定的 AUSF
    N->>N: 驗證 consumer 與授權政策
    N-->>C: Access token
    C->>P: UE 認證 API request<br/>Authorization: Bearer token
    P->>P: 驗證 token 與服務 scope
    P->>P: 進入 UE 認證處理
    P-->>C: API response
```

R17 的 token claims 將發行者 `iss` 對應到 NRF instance ID，`sub` 對應到 consumer instance ID。`aud` 指向適用的 producer instance，或適用的 NF type；`scope` 描述服務及需要的操作範圍，`exp` 表示到期時間。若是對特定 producer 的 token request，已知其 instance ID 時，要依規範提供該目標資訊。[TS 29.510 R17 §6.3.5.2.2、§6.3.5.2.4](https://www.etsi.org/deliver/etsi_ts/129500_129599/129510/17.16.00_60/ts_129510v171600p.pdf)

同一份 token 不會因為已經通過 AUSF，就自然適用於 UDM。AUSF 呼叫 UDM 時，要使用適用於該段互動的授權；其 consumer、audience 與 scope 都可能不同。

### 通知為什麼不能直接套同一組 middleware？

Subscribe 和 Notify 雖然屬於同一組服務互動，卻不採用完全相同的 OAuth 行為。R17 允許依設定對 Subscribe／Unsubscribe 使用 OAuth，但 Subscribe／Notify 的 Notify operation 不使用 OAuth 2.0 access token。[TS 29.500 R17 §6.7.3](https://www.etsi.org/deliver/etsi_ts/129500_129599/129500/17.15.00_60/ts_129500v171500p.pdf)

```mermaid
sequenceDiagram
    participant C as 訂閱者
    participant P as 事件服務提供者

    C->>P: Subscribe，依設定附 access token
    P-->>C: 訂閱成功
    Note over P: 發生訂閱事件
    P->>C: Notify，不使用 OAuth access token
    C-->>P: 通知處理結果
```

因此，如果把整個 callback 路由群組都掛上「缺少 token 就拒絕」的 middleware，合法的 Notify 也可能被擋下。分類要依實際 operation 與適用規範處理；程式路由叫做 `callback`，本身不足以說明裡面每個 API 的性質。SCP 的 notification／callback 轉送還要一併看 §6.10.7。

通知不使用 access token，也不等於來源可以不受驗證。OAuth 的例外，與部署如何保護通知來源，是需要分別處理的問題。

### 中間多了一個 SCP，授權給誰？

在間接通訊中，SCP 可以轉送 consumer 已取得的 token；若採 delegated discovery，也可能在需要時代 consumer 申請。此時授權的主體仍是原始 consumer，不能因為請求經過 SCP，就把所有 token 的 `sub` 都改成 SCP。

CCA（Client Credentials Assertion）可協助接收端驗證原始 consumer。它由 consumer 簽出，與 NRF 核發的 access token 分工不同；CCA 也不提供整份 service request 的完整性保護。[TS 33.501 R17 §13.3.8、§13.4.1.3](https://www.etsi.org/deliver/etsi_ts/133500_133599/133501/17.14.00_60/ts_133501v171400p.pdf)

這和一般 producer 註冊自己的服務也有差別。SCP 轉送 `nausf-auth`，並不表示它成為提供該服務的 AUSF。R17 對 SCP 的 NF 註冊角色另有說明，不能把後端服務直接登記成 SCP 自己提供的 NF services。[TS 29.510 R17 §5.2.2.1](https://www.etsi.org/deliver/etsi_ts/129500_129599/129510/17.16.00_60/ts_129510v171600p.pdf)

## 實際追一次 free5GC 的 AMF → AUSF

前面說的是協定與角色，接下來沿著程式看一次請求。本文固定引用 AMF `b503a56d`、AUSF `fa367119`、NRF `8706ba4b` 與 OpenAPI `a2fc2fa9`，避免之後 main 更新，讀到不同版本的行為。這裡是原始碼解析，不代表這些版本已完整通過所有 R17 安全要求。

### AUSF 啟動時準備了什麼？

在 AUSF 的 [`nrf_service.go`](https://github.com/free5gc/ausf/blob/fa367119a4a24e5beda9b9049b18c47645f81745/internal/sbi/consumer/nrf_service.go) 中，`buildNfProfile()` 會組成註冊資料，並從 [`service_policy.go`](https://github.com/free5gc/ausf/blob/fa367119a4a24e5beda9b9049b18c47645f81745/internal/context/service_policy.go) 取得每個服務的 `AllowedNfTypes`。這一步把服務使用政策交給 NRF，尚未替某次 API 請求發 token。

收到註冊回應後，AUSF 透過 `processRegisterResponse()` 處理 profile 與 OAuth 設定。這裡讀取的 `customInfo.oauth2` 是 free5GC 的自訂慣例，不是 R17 規定每個 NFProfile 都必須提供的 OAuth 開關。

當設定要求啟用 OAuth，[`SetOAuth2Required()`](https://github.com/free5gc/ausf/blob/fa367119a4a24e5beda9b9049b18c47645f81745/internal/context/context.go) 會檢查 NRF URI 和 `NrfCertPem`，從憑證取得 NRF instance ID，成功後才更新啟用狀態。若缺少必要設定，就回傳錯誤。

`NrfCertPem` 是憑證路徑欄位，例如指向 `cert/nrf.pem`。這份實作利用憑證中的公鑰驗證 NRF 簽章，也從 URI SAN 取得預期的 NRF identity。至於簽發 token 的私鑰，應由 NRF 持有；AUSF 不需要拿到 NRF 私鑰才能驗簽。

這裡也能看出一個容易混淆的地方：程式能從本地憑證讀出公鑰與 ID，不等於已對目前連線的請求者完成 mTLS 驗證。信任哪張本地憑證、如何驗證連線對象，是不同步驟。

### AMF 送出認證請求前，先取得授權

AMF 的入口是 [`SendUEAuthenticationAuthenticateRequest()`](https://github.com/free5gc/amf/blob/b503a56dd706d1f9320df97ad523666fdd9e7fd8/internal/sbi/consumer/ausf_service.go)。它先準備 UE 認證資料，再呼叫以下函數取得 token context：

```go
GetTokenCtxForNFInstance(
    models.Nrf_NFMgmt_ServiceName_NAUSF_AUTH,
    models.Nrf_NFMgmt_NFType_AUSF,
    ue.AusfId,
)
```

這段節錄指定了三件事：想使用 `nausf-auth`、目標 NF type 是 AUSF，而且目標是 `ue.AusfId` 對應的 instance。Consumer 的 AMF 身分與 NRF URI，則由 AMF context 組進 `TokenRequest`。[AMF context](https://github.com/free5gc/amf/blob/b503a56dd706d1f9320df97ad523666fdd9e7fd8/internal/context/context.go)

取得 context 後，AMF 把它傳給 `UeAuthenticationsPost()`。這讓後續 API client 可以使用其中的 OAuth token。若 token 取得失敗，函數會先回傳錯誤，不會把失敗當成已取得授權。

### OpenAPI 如何取得與快取 Token？

共用程式位於 [`oauth/get_token_context.go`](https://github.com/free5gc/openapi/blob/a2fc2fa97b0e435d834ccbccdf9082a5dae1f3d7/oauth/get_token_context.go)。`GetTokenCtx()` 接收結構化的 `TokenRequest`，先驗證必要資料，再交給 `sendAccTokenReq()` 處理。

Cache key 包含 consumer NF type／instance ID、target NF type／instance ID、NRF URI 與 scope。因此，兩個不同的 AMF 就算呼叫同一種服務，也不會只因 scope 相同就共用同一個快取項目。快取未到期時可重用；沒有可用 token 才向 NRF 發出請求。

Token request 使用 `client_credentials`，帶上 consumer 與目標資訊。收到回應後，程式會拒絕 `nil` response、缺少 token response body，以及空白的 `access_token`，避免之後送出沒有內容的 Bearer header。HTTP 200 只表示 HTTP 層的成功狀態，client 仍要檢查取得的授權資料能不能使用。

這份程式以 `expires_in` 換算快取的到期時間，再把 TokenSource 放入 context。接收端驗證 JWT 的 `exp` 則是另一道檢查；快取管理不能取代 producer 驗證。

### NRF 如何決定發不發 Token？

NRF 的主要邏輯在 [`internal/sbi/processor/access_token.go`](https://github.com/free5gc/nrf/blob/8706ba4b91c4c4c19122e6412d83b64cead94058/internal/sbi/processor/access_token.go)。`AccessTokenProcedure()` 先執行 `AccessTokenScopeCheck()`，成功後才呼叫 `issueAccessToken()`。

Scope 檢查會查找 consumer 與 producer 的 profile，並透過 `firstRejectedServiceScope()` 檢查目標服務是否允許這個 consumer NF type。以 AMF 申請 `nausf-auth` 為例，NRF 會對照 AUSF 的服務政策；不會只因請求內自行寫了 `nfType=AMF` 就完成所有授權判斷。

通過後，`issueAccessToken()` 將 NRF ID 寫入 issuer、consumer ID 寫入 subject，並依 target 決定 audience。這份版本使用 RS512 簽章，也設定 token 的到期時間。RS512 是此處的實作選擇，不能擴大解讀為 OAuth 2.0 只允許這一種演算法。

身分驗證的路徑也值得注意。TLS 情境會使用已驗證的 client certificate 比對 instance ID；HTTP 情境仍保留按 NF type 與 ID 查找本地憑證的做法。查到一張憑證，並不能單獨證明現在送出請求的人持有對應私鑰。因此 HTTP 測試中能取得 token，不足以證明呼叫者身分已獲得同等保護。

### AUSF 收到請求後，在哪裡驗證？

AUSF 的 [`server.go`](https://github.com/free5gc/ausf/blob/fa367119a4a24e5beda9b9049b18c47645f81745/internal/sbi/server.go) 會替 `nausf-auth` 路由群組掛上 `RouterAuthorizationCheck`。這層 middleware 先讀取 Authorization header，交給 AUSF context 的 `AuthorizationCheck()`；後者再呼叫共用 OpenAPI 的 `VerifyOAuth()`。

```mermaid
flowchart TD
    A["AMF：SendUEAuthenticationAuthenticateRequest"] --> B["GetTokenCtxForNFInstance"]
    B --> C["OpenAPI：GetTokenCtx"]
    C --> D{"快取有適用且未到期的 token？"}
    D -->|有| F["AMF：UeAuthenticationsPost"]
    D -->|沒有| E["NRF：檢查授權並發 token"]
    E --> F
    F --> G["AUSF：RouterAuthorizationCheck.Check"]
    G --> H["AUSFContext.AuthorizationCheck"]
    H --> I["OpenAPI：VerifyOAuth"]
    I --> J{"驗證成功？"}
    J -->|是| K["進入 UE 認證 handler"]
    J -->|否| L["中止請求，回傳錯誤"]
```

[`VerifyOAuth()`](https://github.com/free5gc/openapi/blob/a2fc2fa97b0e435d834ccbccdf9082a5dae1f3d7/oauth/oauth.go) 會檢查 Bearer header 格式，使用設定的公鑰驗證簽章與允許的演算法，要求 expiration 存在，並核對 issuer、audience 與 service scope。AUSF 傳入的預期 issuer 和 producer identity 來自本地設定，不能直接相信 token 自己聲稱的身分。

此處的 audience policy 接受本 AUSF instance ID 或 AUSF type；scope 則以分隔後的項目比對服務名稱。因此，一份給 UDR 的 token，即使簽章有效，也不能只因為同樣由 NRF 發出，就通過 AUSF 的 audience 檢查。

這個共用函數主要驗證服務授權，不會替業務 handler 判斷某個 session 是否存在、某筆資源是否屬於呼叫者。Token 通過後，仍然要繼續執行相應的業務檢查。

### 從錯誤看懂每道檢查

閱讀這條流程時，可以把錯誤發生的位置一起記下來。缺少 `NrfCertPem` 可能在啟動時就失敗；consumer 不符合服務政策，可能拿不到 token；拿到 token 後，若 audience 或 expiration 不符，又會在 producer 端被拒絕。它們不都是「API 壞了」，也不是看到 401 就能直接判定 NRF 有問題。

R17 對受保護 API 的缺少／無效 token 與 scope 不足有不同回應要求，分別涉及 401、403 及 `WWW-Authenticate`。目前所引用的 AUSF middleware 仍把驗證錯誤統一回成 401，這就是規範與該版本實作需要分開閱讀的例子。[TS 29.500 R17 §6.7.3](https://www.etsi.org/deliver/etsi_ts/129500_129599/129500/17.15.00_60/ts_129500v171500p.pdf)、[AUSF middleware](https://github.com/free5gc/ausf/blob/fa367119a4a24e5beda9b9049b18c47645f81745/internal/util/router_auth_check.go)

回到開頭的相簿故事，授權讓沖印網站取得完成工作的能力，而不用拿到小華的完整帳密。在 5G 核心網中，同樣需要把「誰提出請求」和「允許使用哪些服務」交代清楚。追 free5GC 原始碼時，沿著 consumer 申請、NRF 核發、producer 驗證這條路走，就能定位每項設定與檢查各自負責的部分。

## 參考資料

- [RFC 6749：OAuth 2.0 Authorization Framework](https://www.rfc-editor.org/rfc/rfc6749.html)
- [RFC 6750：Bearer Token Usage](https://www.rfc-editor.org/rfc/rfc6750.html)
- [RFC 7519：JSON Web Token](https://www.rfc-editor.org/rfc/rfc7519.html) 與 [RFC 7515：JSON Web Signature](https://www.rfc-editor.org/rfc/rfc7515.html)
- [RFC 9700：OAuth 2.0 Security Best Current Practice](https://www.rfc-editor.org/rfc/rfc9700.html)，用於一般 OAuth 部署的補充，不視為 R17 原始條文。
- [TS 33.501 V17.14.0](https://www.etsi.org/deliver/etsi_ts/133500_133599/133501/17.14.00_60/ts_133501v171400p.pdf)：5G 安全架構、NF 身分驗證、OAuth 與 CCA。
- [TS 29.500 V17.15.0](https://www.etsi.org/deliver/etsi_ts/129500_129599/129500/17.15.00_60/ts_129500v171500p.pdf)：SBI 授權、錯誤回應、Notify 與 SCP。
- [TS 29.510 V17.16.0](https://www.etsi.org/deliver/etsi_ts/129500_129599/129510/17.16.00_60/ts_129510v171600p.pdf)：NFProfile 與 access token API 資料模型。
- [OAuth 2.0 Authorization in 5G Core Networks: Architecture, Workflows, and Security Challenges](https://www.linkedin.com/pulse/oauth-20-authorization-5g-core-networks-architecture-ickcf/)：角色與流程的延伸閱讀。文章提出的 Hyperledger Fabric 方案不是 R17 必要架構；本文的協定要求以 3GPP 與 IETF 文件為準。
