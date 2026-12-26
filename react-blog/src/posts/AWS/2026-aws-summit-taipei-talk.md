---
title: 2026 AWS Summit Taipei Talk 營運轉型的幕後真相：AWS Educate 校園大使的自動化開發揭密
date: 2026-7-20 22:24:42
tags: [AWS, AWS Summit]
---

## 前言

去年參與 AWS Summit Taipei 時，我是以 AWS Educate 校園大使的身分在 Youth Tech Booth 和來自不同背景的與會者交流，沒想到今年有機會以 Lightning Talk Speaker 的身分站上 AWS Summit 的舞台，和 Dev Team 的夥伴一起分享我們這一年多來的開發成果！

這次分享的主題是「營運轉型的幕後真相：AWS Educate 校園大使的自動化開發揭密」，主要介紹我們如何運用 AWS 的雲端服務解決大使團隊在營運上遇到的問題，其中包含自動化信件與活動管理系統 TPET，以及校園大使官方網站的建置。

這篇文章想來記錄一下 TPET 這個產品的開發背景，以及一些我們在系統架構設計上的考量!

![AWS Educate 團隊夥伴在 AWS 標誌前合照](images/AWS/2026-aws-summit-taipei-talk/img1.png)

## What is TPET?

**TPET（Tailored Participation Event Tool）** 是 AWS Educate Dev Team 為了解決大使團隊在舉辦活動時遇到的營運問題所開發的產品。過去大使團隊中負責 Event 職能的夥伴，在每次活動的報名截止後，需要手動匯出報名表單的 Spreadsheet，整理參與者的資訊，再根據每位參與者的資料客製化寄出信件，整個過程真得耗費非常大量的時間。

假設今天舉辦一場有 1,000 位參與者的活動，從活動開始前到活動結束，我們可能需要寄出：

- 1,000 封活動錄取通知
- 1,000 封活動行前通知
- 1,000 封活動回饋問卷
- 1,000 封附有個人參與證明的信件

而且這些信件並不是單純把同一份內容寄給所有人，信件中的姓名、活動資訊，甚至是附件，都可能需要根據收件者的資料進行客製化，所以光是一場活動就可能產生數千封信件，更不用說大使團隊經常同時籌備好幾場活動了。

也因此 2024 年前輩們開創了 TPET 這個產品，讓現在的大使只需要在平台上準備信件模板、上傳收件者名單並完成相關設定，系統就可以根據 Spreadsheet 中每一筆資料自動產生對應的信件內容，甚至是客製化的參與證明，把整個流程自動化來讓我們把更多心力放在活動的設計與籌備上。

## 如何實現可靠的大量客製化寄信？

### 為什麼採用非同步架構？

其實如果只是要完成寄信這件事，直接使用 Amazon SES 的 API 就可以做到了，但今天我們的情境是一次寄出上千封客製化信件，而且在真正寄出每一封信之前，可能還需要讀取 S3 上的模板、處理收件者資料、產生客製化附件，以及操作資料庫等，而這些流程中任何一個外部服務的請求都有可能失敗。

舉例來說，假設今天要寄出 1,000 封信件，當系統處理到第 500 封時遇到 SES Throttling，剩下的信件該怎麼辦？如果直接重新執行整個寄信流程，前面已經成功寄出的 499 封信件是否又會被寄一次？再來，如果整個寄信流程都是同步執行，使用者也可能在等待的過程中遇到 API Timeout，甚至無法得知究竟有多少封信已經成功寄出。

這些狀況都會影響整個系統的可靠性，也讓負責寄信的大使很難判斷哪些信件需要補寄，所以在 Email Service 的設計上，我們使用 AWS Lambda + Amazon SQS，將整個寄信流程拆分成不同階段，以非同步的方式進行處理。

![Email Service Architecture](https://raw.githubusercontent.com/aws-educate-tw/aws-educate-tpet-backend/dev/imgs/TPET-v2-email-service.jpg)

在 TPET 中，當使用者發起一批寄信請求後，系統會建立一筆 Run 紀錄，接著在背景讀取收件者名單，為每位收件者建立個別的 Email Task，再透過 SQS 交由後續的 Lambda 處理信件內容及寄送操作。透過這樣的方式，大使就不需要等待所有信件寄完才離開頁面，而 SQS 也可以作為不同處理階段之間的 Buffer，避免瞬間湧入的請求直接打到下游服務。

### 非同步之後，怎麼處理失敗的請求？

因為大使計畫的信件是否送達其實是會影響活動參與者權益，比方說錄取通知、優惠券發放等等，所以當 TPET 沒有成功寄出信件，我們需要盡可能快速知情並且做補救動作。也因此要如何讓整個流程可驗證、可追蹤，以及在遇到問題時有辦法進行後續處理，是我們在開發上花了不少時間的地方。

針對這部分，回到 TPET 使用 SQS 搭配 Lambda 的架構中，會發現 AWS 其實有提供幾個我們可以考慮使用的機制：

- **Visibility Timeout**：當 Lambda 取得 SQS Message 後，該訊息會暫時對其他 Consumer 隱藏，讓 Lambda 有足夠的時間完成處理。
- **Report Batch Item Failures**：讓 Lambda 能夠回報一個 Batch 中哪些 Message 處理失敗，避免因為其中一筆請求失敗而重試整批已經完成的工作。
- **Dead Letter Queue（DLQ）**：當訊息經過設定次數的接收與重試後仍無法完成處理，可以將其隔離至 DLQ，供開發團隊後續追蹤與處理。

## RSVP — 從自動化寄信到活動管理

### 為什麼需要 RSVP Service？

在解決大量寄信的問題後，其實活動營運上還有另一個蠻常遇到的問題，就是如何統計參與者的出缺席意願。假設今天活動錄取了 1,000 位參與者，但我們並不知道這 1,000 位參與者最後有多少人會出席，而為了準備場地、餐點，或是釋出名額給候補者，活動團隊通常還需要再寄出一封確認出席意願的信件。

過去可能會透過額外的表單收集回覆，再由團隊成員將回覆結果與原始報名名單進行比對，但當同一場活動需要進行多次通知時，資料就容易散落在不同的表單、Spreadsheet 和寄信紀錄中。所以今年我們在 TPET 中加入了 RSVP 功能，讓參與者收到信件後，可以直接透過信件中的連結回覆自己的出席意願，而活動負責人也可以直接在 TPET 上追蹤回覆狀態。

### RSVP Service 的架構設計

![RSVP Service Architecture](https://raw.githubusercontent.com/aws-educate-tw/aws-educate-tpet-backend/dev/imgs/TPET-v2-rsvp-service.jpg)

在使用者發起一筆 RSVP 類型的寄信任務時，Email Service 會透過 API 與 RSVP Service 進行互動，建立對應的參與者資料，並產生與個別參與者相關聯的 JWT，將其帶入客製化的信件中。

從架構圖上看，RSVP Service 的流程其實蠻單純的，不過光是「同一場活動可能會寄好幾次出席確認信」這件事，當時就讓我們討論了好一陣子 XD

比方說，第二封確認信都已經寄出去了，這時候有位同學才點開第一封信裡的連結，還能不能回覆？如果兩封信他都回了，答案又不一樣，那負責統計人數的大使該以哪一次的回覆為準？這些情境都會影響我們怎麼驗證信件中的連結。至於同一場活動寄了好幾次信，每次收到的回覆要怎麼記錄，才能讓大使看得出來哪些人改變了出席意願，也是我們在設計資料模型時值得思考的地方。

另外一個我們比較多討論的地方是 DB 的使用成本。如果有注意到前面的架構圖，可能會發現我們在 Email Service 中已經使用了 Aurora Serverless v2，但在 RSVP Service 中卻又另外使用了 DynamoDB。

### 為什麼不直接使用 Email Service 的 Aurora？

其實這背後主要有幾個考量，首先是微服務架構中的 Database per Service。我們希望每個 Service 都可以獨立管理自己業務範圍內的資料，透過 API 與其他服務互動，而不是直接操作其他 Service 的 Database，這樣除了可以降低服務之間的耦合程度，也讓我們有更大的彈性去選擇適合各自使用情境的 Tech Stack。

再來就是使用者體驗和成本上的考量，雖然我們在 Email Service 中使用的 Aurora Serverless v2 有開啟 Auto Pause 的功能，讓資料庫在閒置一段時間後可以將 ACU 降至 0，以節省運算成本，但 RSVP Service 是直接面向活動參與者的服務，我們希望使用者在送出回覆後可以很快地得到結果，如果使用者在不同時間點操作會讓整體成本變得很高。

因此最後選擇使用 DynamoDB 的 On-demand Capacity Mode，依照實際的讀寫請求量計費，同時避免 Aurora Auto Pause 所帶來的資料庫恢復等待時間。

> 這邊並不是 DynamoDB 一定比 Aurora 好，而是兩個 Service 的資料存取方式、流量特性，以及對回應時間的需求本來就不太一樣，所以採取哪個 DB 還是以團隊需求為主。

## AWS Summit Taipei 2026 — Lightning Talk

這次分享的場地和過去舉辦 Workshop 時的場地不太一樣，是一個開放式的空間，前面大約有二、三十個座位，後方也有空間可以讓經過的與會者停下來聆聽。

![AWS Summit Taipei 2026 Lightning Talk 的開放式場地與座位](images/AWS/2026-aws-summit-taipei-talk/img2.png)

這次我們採用的是比較偏向對談的分享形式，由負責不同開發項目的夥伴，分別從營運痛點、使用者需求和技術架構等角度介紹這些產品。而我自己主要負責分享我們在七屆期間完成的 Email Service 背後的非同步架構，以及我們在開發過程中對於系統穩定性和容錯性的考量。

![在 Lightning Talk 台上介紹 TPET 的寄信架構](images/AWS/2026-aws-summit-taipei-talk/img3.png)

## 結語

很開心能透過這次 AWS Summit 的機會，將這些平常在開發過程中累積的經驗分享出去，也很感謝一路上的夥伴們！特別是謝謝讓我們可以上台的 Boyi、Phoebe，這次的 speaker Vincent、Tiffany、Selina、Angela，還有在背後一直推動我們的 mentor Shiun、Harry、Tony，以及 Dev Team 的大家!

![AWS Educate Dev Team 五位 Lightning Talk 講者合照](images/AWS/2026-aws-summit-taipei-talk/img4.png)

## Reference

- [TPET 官方網站](https://tpet.aws-educate.tw/)
- [TPET Backend — GitHub](https://github.com/aws-educate-tw/aws-educate-tpet-backend)
- [Email Service Source Code](https://github.com/aws-educate-tw/aws-educate-tpet-backend/tree/dev/src/email_service)
- [RSVP Service Source Code](https://github.com/aws-educate-tw/aws-educate-tpet-backend/tree/dev/src/rsvp_service)
- [AWS Summit Taipei 2026 分享簡報](https://docs.google.com/presentation/d/11lbNHyx2paxU1Q4SttxivvYp6svXYxUP/edit)
