---
title: High Availability in Kubernetes:From Traffic Failover to State Recovery
date: 2026-12-08
tags: [kubernetes, high-availability]
---

## Table of Content

- [Intro](#intro)
- [1. Introduction: Why Multiple Pods Are Not Enough](#1-introduction-why-multiple-pods-are-not-enough)
- [2. Common Techniques for High Availability](#2-common-techniques-for-high-availability)
- [3. Active-Active Architectures](#3-active-active-architectures)
- [4. Active-Backup Architectures](#4-active-backup-architectures)
- [5. Beyond a Single Cluster](#5-beyond-a-single-cluster)
- [6. High Availability for Stateful Services](#6-high-availability-for-stateful-services)
- [7. High Availability for Asynchronous Workloads](#7-high-availability-for-asynchronous-workloads)
- [8. Failure Isolation and Resilience](#8-failure-isolation-and-resilience)
- [9. Evaluating High Availability Through Failure Injection](#9-evaluating-high-availability-through-failure-injection)
- [10. Conclusion: Choosing the Right HA Architecture](#10-conclusion-choosing-the-right-ha-architecture)
- [11. References](#11-references)

---

## Intro

k8s 是一套開源的容器編排平台，他可以管理容器化應用程式的部署、擴縮與生命週期，透過 Deployment、ReplicaSet 等控制器持續比對實際運作狀態與預期狀態，讓 Pod 在發生故障或意外終止時自動建立新的 Pod，維持設定的副本數量。另外他也可以搭配 Horizontal Pod Autoscaler（HPA），根據 CPU、記憶體或自訂指標調整應用程式的副本數量，以因應流量變化。

但 Pod 能夠重新啟動，不代表服務就能從故障中完整恢復。當 Pod 意外終止時，原本儲存在程序記憶體中的 Session、連線資訊、交易狀態或尚未完成的工作，都可能隨著程序消失。如果這些狀態沒有透過複寫、共享儲存或 Checkpoint 等機制妥善保存，即使 Kubernetes 成功建立新的 Pod，也不代表原本的服務狀態能夠延續。

### 電商平台實際案例

隨著促銷活動或熱門商品帶來大量流量，平台可能採用 Kubernetes 作為 infra 來部署多個應用程式 Pod，並透過 HPA 根據負載自動擴縮。當流量超過現有 Pod 的處理能力時，系統可以增加副本，分散後續請求的負載。

![Shopify 搜尋服務的 Elasticsearch StatefulSet 包含 Pod 0、Pod 1 到 Pod 119。每個 Pod 透過各自的 PVC 使用持久磁碟。](/images/shopify-search-elasticsearch-statefulset.png)

*Figure 1. Shopify 搜尋服務的實際部署案例。圖中的 Elasticsearch StatefulSet 管理 120 個 Pod 副本，紫色方塊是執行 Elasticsearch 的 Pod。每個 Pod 都透過自己的 PVC 使用持久磁碟。* [Leila Vayghan，KubeCon Europe 2023，第 9 頁](https://www.youtube.com/watch?v=a0aNdOUDqhA)

但如果其中一個 Pod 在處理訂單的過程中突然故障，情況就不只是重新建立一個 Pod 這麼簡單。買家可能已經完成付款卻尚未收到訂單確認，購物車中的商品與使用者 Session 可能仍保留在原本 Pod 的記憶體中，甚至同一筆交易也可能因為請求重試而被重複執行。即使新的 Pod 已經成功啟動，這些資訊與工作進度也不會自動恢復。

付款流程同樣需要保存故障前的進度。Shopify 的 Payment Service 會把付款請求和執行進度存進資料庫。收到帶有相同冪等鍵（idempotency key）的重試時，服務會查出這筆付款上次做到哪一步，再繼續處理。 [Shopify Payment Service 案例](https://shopify.engineering/building-resilient-graphql-apis-using-idempotency)

因此，**Kubernetes 能夠維持工作負載的預期副本數量，但服務是否具備高可用性（High Availability, HA），還取決於故障發生後，流量、連線、應用狀態與未完成的工作能否妥善接續。**

本文將從 Kubernetes Service 的流量轉送機制出發，介紹 Active-Active、Active-Backup、跨叢集故障切換，以及有狀態服務的恢復方式，最後探討如何透過故障隔離與容量規劃，降低服務中斷的影響。

## 1. Introduction: Why Multiple Pods Are Not Enough

先來看一個常見的 Kubernetes 應用架構。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["External Entry Point"]
  n3["Kubernetes Service"]
  n4["Pod A"]
  n5["Pod B"]
  n6["Pod C"]
  n7["State Store"]
  n8["Node A"]
  n9["Node B"]
  n10["Node C"]
  n11["Entry Failure"]
  n12["Pod / Node Failure"]
  n13["State Loss"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n3 --> n5
  n3 --> n6
  n4 --> n7
  n5 --> n7
  n6 --> n7
  n8 --> n4
  n9 --> n5
  n10 --> n6
  n11 -.-> n2
  n12 -.-> n8
  n13 -.-> n7
~~~

*Figure 2. Different failure points along a Kubernetes service path.*

從 Client 發送請求到應用程式完成處理，至少會經過入口、Service Data Plane、應用程式與資料儲存層。只要其中一個環節存在 Single Point of Failure（SPOF），即使其他元件具有多個副本，服務仍可能中斷。

### 1.1 Self-healing vs. High Availability

Kubernetes 提供 Self-healing 能力。例如，當 Deployment 管理的 Pod 發生故障時，Controller 會嘗試建立新的 Pod，以維持期望的副本數量。

然而，重新建立 Pod 需要時間。如果系統只有一個 Pod，從故障發生到新 Pod 完成啟動的這段期間，服務仍然無法處理請求。

| 概念 | 主要目標 |
| --- | --- |
| Self-healing | 自動將系統恢復至預期狀態 |
| High Availability | 將服務中斷的時間與影響降至可接受範圍 |
| Fault Tolerance | 在特定故障模型下，系統仍能持續正確運作 |
| Disaster Recovery | 在大規模故障或災難後恢復服務及資料 |
| Resilience | 系統承受、適應及恢復故障的整體能力 |

Self-healing 是實現 HA 的一種手段，但不是 HA 本身。

### 1.2 What Should Be Preserved During a Failure?

在設計 HA 架構之前，我們需要先決定故障發生後，希望保留什麼。

~~~mermaid
flowchart TD
  n1["High Availability"]
  n2["Traffic Availability"]
  n3["New requests can reach healthy instances"]
  n4["Connection Continuity"]
  n5["Existing connections can survive"]
  n6["Session Continuity"]
  n7["Application session can be recovered"]
  n8["Work Continuity"]
  n9["Unfinished work can be resumed"]
  n1 --> n2
  n2 --> n3
  n1 --> n4
  n4 --> n5
  n1 --> n6
  n6 --> n7
  n1 --> n8
  n8 --> n9
~~~

*Figure 3. Four different recovery objectives in a highly available service.*

對 Stateless HTTP API 而言，只要下一個請求能成功抵達健康的 Pod，可能就已經符合服務需求。

但對 WebSocket、資料庫、5G Core Network Function 或長時間執行的背景工作而言，重新建立一條連線往往還不夠。接手的 instance 可能需要取得原本的 Session Context、交易紀錄或工作進度。

因此，本文會從四種恢復目標來比較不同的 HA 技術：

| 恢復目標 | 需要回答的問題 |
| --- | --- |
| Traffic Availability | 新請求能否抵達健康 instance ？ |
| Connection Continuity | 原本的網路連線是否需要重新建立？ |
| Session Continuity | 新 instance 能否延續原本的應用會話？ |
| Work Continuity | 尚未完成的工作是否能夠恢復？ |

## 2. Common Techniques for High Availability

無論採用 Active-Active 或 Active-Backup，大多數 HA 架構都需要處理幾個共通問題：
- 如何發現可用 instance?
- 如何偵測故障?
- 如何選擇接手者?
- 接手者是否具備足夠的容量?

### 2.1 Service Discovery and Endpoint Management

當一個服務具有多個 instance 時，Client 或負責轉送流量的元件需要知道目前有哪些 instance 可用。在 K8s 中，Service 提供穩定的服務存取方式，透過 Label Selector，Service 可以對應到一組 Pod，而 EndpointSlice 則記錄這些端點的 IP、Port 與相關狀態。

~~~mermaid
flowchart TD
  n1["Pod A — Ready"]
  n2["EndpointSlice Controller"]
  n3["Pod B — Ready"]
  n4["Pod C — Not Ready"]
  n5["Service Selector"]
  n6["EndpointSlice"]
  n7["Service Data Plane"]
  n8["Client"]
  n1 -->|Pod status| n2
  n3 -->|Pod status| n2
  n4 -. Pod status .-> n2
  n5 --> n2
  n2 --> n6
  n6 -->|Endpoint information| n7
  n8 --> n7
  n7 --> n1
  n7 --> n3
~~~

*Figure 4. EndpointSlice provides endpoint information to the Service Data Plane.*

當 Pod 不再符合就緒條件時，EndpointSlice 的狀態會隨之更新，kube-proxy 或其他 Service Data Plane 實作便能根據更新後的資訊調整流量轉送行為。除了 ClusterIP Service，Kubernetes 也提供 Headless Service，當 Service 設定 `clusterIP: None` 時，DNS 可以直接提供對應的 Pod 位址，讓 Client 自行選擇後端。

兩者的差異在於，前者主要由 Kubernetes Data Plane 負責轉送，後者則將端點選擇的責任交給 Client 或其他服務發現機制。

### 2.2 Health Check and Failure Detection

知道有哪些服務 instance，不代表知道哪些 instance 仍然正常。常見的故障偵測方式可以分為 Active Health Check 與 Passive Health Check:
- Active Health Check: 會定期向服務發送探測請求，例如 HTTP Health Endpoint、TCP Connection 或 Heartbeat
- Passive Health Check: 則根據實際流量的執行結果判斷服務是否異常，例如 Connection Reset、Timeout 或連續出現 HTTP 5xx。

Kubernetes 本身提供三種 Probe：

| Probe | 用途 | 失敗後的主要行為 |
| --- | --- | --- |
| Startup Probe | 確認應用程式是否完成啟動 | 達到失敗門檻後重啟 Container |
| Liveness Probe | 確認應用程式是否仍正常運作 | 達到失敗門檻後重啟 Container |
| Readiness Probe | 確認應用程式是否可以接收流量 | 更新 Pod 就緒狀態 |

Readiness Probe 對 Service HA 尤其重要，因為應用程式的程序仍在執行，不代表它目前有能力處理請求。例如，一個 API Server 可能因為內部 Thread Pool 耗盡而無法回應請求，但 process 本身並沒有停止，若健康檢查只確認程序是否存活，就可能持續將流量送往已經無法正常服務的 instance 。

~~~mermaid
flowchart TD
  n1["Healthy"]
  n2["Unhealthy"]
  n3["Remove or deprioritize endpoint"]
  n4["Select healthy endpoint"]
  n5["Continue serving"]
  n6["Recovery threshold"]
  n7["Eligible for traffic"]
  n1 -->|Failure detected| n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n2 -->|Recovery detected| n6
  n6 -->|Passed| n7
  n7 --> n1
~~~

*Figure 5. Failure detection, endpoint exclusion and recovery.*

> 補充: 
> 
> 故障偵測也存在速度與準確度的取捨。過短的 Timeout 可能將暫時性的網路延遲誤判為故障；過長的 Timeout 則會延長服務切換時間。因此，除了探測頻率，實際系統通常還會設定 Failure Threshold、Recovery Threshold 或 Hold-down Period，避免服務在健康與異常狀態之間頻繁切換。

### 2.3 Endpoint Selection and Traffic Policies

當系統取得一組健康端點後，下一個問題是：應該選擇哪一個端點處理請求？

| 策略 | 運作方式 |
| --- | --- |
| Round Robin | 依序選擇不同 instance  |
| Weighted Load Balancing | 依權重分配流量 |
| Least Connections | 優先選擇目前連線較少的 instance  |
| Priority-based Routing | 優先選擇指定端點群組 |
| Consistent Hashing | 降低端點變動造成的重新映射 |
| Session Affinity | 盡量讓同一 Client 使用相同後端 |
| Locality-based Routing | 優先選擇鄰近的服務端點 |

不同的 Kubernetes Data Plane、Load Balancer 或 Service Mesh 支援的演算法不一定相同。Kubernetes Service 本身也提供數個會影響流量轉送的設定，例如：

~~~yaml
apiVersion: v1
kind: Service
metadata:
  name: application
spec:
  selector:
    app: application
  internalTrafficPolicy: Cluster
  externalTrafficPolicy: Cluster
  ports:
    - port: 80
      targetPort: 8080
~~~

像是 `internalTrafficPolicy: Local` 會限制叢集內的 Service 流量使用本地 Node 的端點，如果本地沒有可用端點，即使其他 Node 上仍有健康的 Pod，也可能無法存取服務。

相較之下支援 trafficDistribution 的 K8s 版本可以表達路由偏好，例如優先使用同一 Zone 的端點，並在本地端點不足時回退至其他區域。

兩者看似都是 Locality-based Routing，但對 HA 的影響並不相同：一種是限制，另一種是偏好。

### 2.4 Pod Placement and Failure Domains

假設我們建立了三個 Pod，但 Scheduler 將它們全部安排在同一台 Worker Node 上。當該 Node 故障時，三個副本仍會同時失效。

~~~mermaid
flowchart TD
  n1["Without Failure Domain Awareness"]
  n2["Node A — Failed"]
  n3["Pod 1 / Pod 2 / Pod 3"]
  n4["With Failure Domain Awareness"]
  n5["Node A — Failed (spread)"]
  n6["Pod 1"]
  n7["Node B"]
  n8["Pod 2"]
  n9["Node C"]
  n10["Pod 3"]
  n1 --> n2
  n2 --> n3
  n4 --> n5
  n5 --> n6
  n4 --> n7
  n7 --> n8
  n4 --> n9
  n9 --> n10
~~~

*Figure 6. Replica count alone does not guarantee fault isolation.*

為了避免副本集中在同一個 Failure Domain，可以使用 Pod Anti-Affinity 或 Topology Spread Constraints。

以下是一個將 Pod 分散至不同 Node 的設定：

~~~yaml
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: DoNotSchedule
    labelSelector:
      matchLabels:
        app: application
~~~

如果叢集部署於多個 Availability Zone，也可以使用 topology.kubernetes.io/zone 作為分布依據。

#### Pod Disruption Budget（PDB）

PDB 可以限制透過 Eviction API 進行的自願性中斷，例如 Node Drain。但它無法阻止 Node Crash、硬體故障等非自願性中斷，也不是所有刪除操作都受到 PDB 約束。

~~~yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: application-pdb
spec:
  minAvailable: 2
  selector:
    matchLabels:
      app: application
~~~


Pod Placement 解決的是副本之間的故障相關性，PDB 則是限制特定維護操作造成的服務中斷。兩者需要搭配使用。

### 2.5 Graceful Termination and Connection Draining

不過並非所有服務中斷都來自故障，Rolling Update、Node Maintenance 與 Pod Scale-in 等行為也可能導致原本處理請求的 Pod 被終止。

理想的情況是，Pod 在真正停止前，先停止接收新的工作，並完成目前正在處理的請求。

~~~mermaid
sequenceDiagram
  participant K as Kubernetes
  participant P as Service Data Plane
  participant T as Terminating Pod
  participant H as Healthy Pod
  participant C as Client
  K->>T: Initiate termination
  par Endpoint reconciliation
  K->>P: Update endpoint conditions
  P->>P: Stop regular routing to Pod A
  and Application shutdown
  K->>T: PreStop / SIGTERM
  T->>T: Drain in-flight requests
  end
  C->>P: New connection
  P->>H: Forward request
  H->>C: Response
  T->>T: Finish remaining work
  T->>T: Process exits
~~~

*Figure 7. Graceful termination and endpoint reconciliation.*

Kubernetes EndpointSlice 提供 ready、serving 和 terminating 等條件，讓流量轉送元件可以辨識正在終止的端點。

應用程式也需要適當處理 SIGTERM，並透過 terminationGracePeriodSeconds 保留足夠時間完成既有工作。

~~~yaml
spec:
  terminationGracePeriodSeconds: 60
  containers:
    - name: application
      image: application:latest
      lifecycle:
        preStop:
          exec:
            command:
              - /bin/sh
              - -c
              - sleep 5
~~~

這段設定以短暫延遲作為範例，讓端點資訊有機會更新。但固定等待時間並不是完整的 Connection Draining 保證，實際上仍需要考量 Load Balancer 的更新延遲及應用程式的 Shutdown 行為。假設 Node 突然斷電，Pod 便無法執行上述 Graceful Termination 流程。因此，計畫性終止與非計畫性故障需要分別設計及驗證。

### 2.6 Active-Active, Active-Backup and Data Roles

Active-Active 與 Active-Backup 描述的是服務 instance 在正常運作時的角色。

在 Active-Active 架構中，多個 instance 同時提供服務；Active-Backup 則由主要 instance 提供服務，備援 instance 在故障發生後接手。

不過，同一套系統可以在不同層級採用不同的 HA 模式。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["Floating VIP"]
  n3["Entry Node A — Active"]
  n4["Kubernetes Service"]
  n5["Pod A"]
  n6["Primary Database"]
  n7["Pod B"]
  n8["Pod C"]
  n9["Entry Node B — Standby"]
  n10["Standby Database"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n5 --> n6
  n4 --> n7
  n7 --> n6
  n4 --> n8
  n8 --> n6
  n2 -. Failover .-> n9
  n9 --> n4
  n6 -->|Replication| n10
~~~

*Figure 8. Different HA roles can coexist within the same architecture.*

例如，MetalLB L2 可以由一台 Node 負責對外宣告 VIP，但後端仍有多個 Pod 同時處理流量。這些 Pod 也可能共同存取一個 Primary Database，而資料庫再將資料同步至 Standby。

因此，描述一個系統是 Active-Active 或 Active-Backup 時，需要先指出正在討論的是入口、應用服務、工作所有權，還是資料寫入角色。

### 2.7 Cold, Warm and Hot Standby

Active-Backup 架構還可以根據備援 instance 的就緒程度進一步分類。

~~~mermaid
flowchart TD
  n1["Cold Standby"]
  n2["Backup — Stopped"]
  n3["Start on failure"]
  n4["Warm Standby"]
  n5["Backup — Partially ready"]
  n6["Scale and promote"]
  n7["Hot Standby"]
  n8["Backup — Ready"]
  n9["Take over"]
  n10["Active-Active"]
  n11["Load Balancer"]
  n12["Instance A"]
  n13["Instance B"]
  n1 --> n2
  n2 --> n3
  n4 --> n5
  n5 --> n6
  n7 --> n8
  n8 --> n9
  n10 --> n11
  n11 --> n12
  n11 --> n13
~~~

*Figure 9. Standby strategies with different readiness levels.*

| 架構 | 備援狀態 | 接管所需操作 |
| --- | --- | --- |
| Cold Standby | 尚未啟動 | 部署、啟動、恢復狀態 |
| Warm Standby | 已部分運作 | 擴容、狀態恢復、角色提升 |
| Hot Standby | 已準備接管 | 角色提升與流量切換 |
| Active-Active | 已處理正式流量 | 重新分配流量與必要的狀態處理 |

備援程度越高，通常能減少故障後需要執行的操作，但也會增加平時的資源成本。

對允許數分鐘甚至更長恢復時間的系統，Cold 或 Warm Standby 可能已經足夠。對需要快速接管的服務，Hot Standby 或具備充足剩餘容量的 Active-Active 架構則更為適合。

### 2.8 Static Stability and Spare Capacity

假設三個 Pod 分散在三個 Availability Zone，每個 Pod 最多可以處理 100 RPS，而目前整體流量為 240 RPS。

正常情況下，三個 Pod 的總容量為 300 RPS。但當其中一個 AZ 發生故障後，即使流量成功切換至剩餘兩個 AZ，總容量也只剩下 200 RPS。

~~~mermaid
flowchart TD
  n1["Before Failure — 240 RPS"]
  n2["AZ A — 80 / 100 RPS"]
  n3["AZ B — 80 / 100 RPS"]
  n4["AZ C — 80 / 100 RPS"]
  n5["After AZ Failure — 240 RPS"]
  n6["AZ A — Unavailable"]
  n7["AZ B — 120 / 100 RPS"]
  n8["Overload — 40 RPS capacity shortage"]
  n9["AZ C — 120 / 100 RPS"]
  n1 --> n2
  n1 --> n3
  n1 --> n4
  n5 --> n6
  n5 --> n7
  n7 --> n8
  n5 --> n9
  n9 --> n8
~~~

*Figure 10. Successful traffic failover can still result in service overload.*

若希望系統能承受一個 AZ 的故障，每個 AZ 的容量至少需要達到：

$$
\frac{240}{3-1}=120\ \text{RPS}
$$

也就是在正常運作時，三個 AZ 的平均使用率不能超過約 66.7%，才有足夠的理論容量承接一個 AZ 的流量。

實際部署還需要為流量波動、負載不均及效能瓶頸保留額外空間。

這個概念稱為 Static Stability：系統應盡可能在故障發生之前，就具備承受故障所需的資源，而不是完全依賴故障後的擴容。

Horizontal Pod Autoscaler（HPA）與 Node Autoscaling 可以協助恢復容量，但新增 Node、下載 Container Image、啟動應用及建立連線都需要時間。故障發生的當下，系統仍需要由現有的健康 instance 承接流量。

這也是為什麼 HA 設計需要同時考慮副本數量、故障範圍與服務容量。

## 3. Active-Active Architectures

Active-Active 的基本概念是讓多個 instance 在正常情況下同時提供服務。當其中一個 instance 發生故障時，系統會停止將流量送往該 instance，並由其他健康 instance 繼續承接請求。在 Kubernetes 中，可以透過不同層級實現這種架構，差異主要在於由誰掌握後端資訊，以及由誰負責選擇流量的目的地。

~~~mermaid
flowchart TD
  n1["Active-Active"]
  n2["Service Data Plane"]
  n3["kube-proxy / eBPF"]
  n4["Network Layer"]
  n5["BGP + ECMP"]
  n6["Infrastructure Layer"]
  n7["Multi-AZ Load Balancer"]
  n8["Client Layer"]
  n9["Headless Service + gRPC"]
  n10["Proxy Layer"]
  n11["Istio / Envoy"]
  n1 --> n2
  n2 --> n3
  n1 --> n4
  n4 --> n5
  n1 --> n6
  n6 --> n7
  n1 --> n8
  n8 --> n9
  n1 --> n10
  n10 --> n11
~~~

*Figure 11. Active-Active architectures at different layers.*

### 3.1 Kubernetes-native Service Load Balancing

Kubernetes Service 搭配多個就緒的 Pod，就是一種基本的 Active-Active 架構。假設一個 Deployment 建立了三個 Pod，而 Service 透過 Label Selector 將它們納入相同的後端集合。Client 不需要知道每個 Pod 的 IP，只需要使用 Service 提供的 ClusterIP 或 DNS Name。

~~~mermaid
flowchart TD
  n1["Client Pod"]
  n2["ClusterIP"]
  n3["Service Data Plane — iptables / nftables / IPVS / eBPF"]
  n4["Pod A"]
  n5["Pod B"]
  n6["Pod C"]
  n7["EndpointSlice"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n3 --> n5
  n3 --> n6
  n7 -. Endpoint information .-> n3
~~~

*Figure 12. Kubernetes-native Service load balancing.*

kube-proxy 會根據 Service 與 EndpointSlice 的資訊，在節點上維護對應的流量轉送規則。在其他實作中，例如 Cilium，也可以透過 eBPF 提供 Service Load Balancing。這裡的 ClusterIP 是一個虛擬服務位址，實際流量轉送由節點上的 Service Data Plane 處理。

當 Pod A 發生故障後，其就緒狀態與相關端點資訊會在故障被偵測後更新。新建立的連線便可以改由 Pod B 或 Pod C 處理。

~~~mermaid
flowchart TD
  n1["Before Failure"]
  n2["Client — before"]
  n3["Service — before"]
  n4["Pod A"]
  n5["Pod B"]
  n6["Pod C"]
  n7["After Endpoint Update"]
  n8["Client — after"]
  n9["Service — after"]
  n10["Pod A — Failed / Excluded"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n3 --> n5
  n3 --> n6
  n7 --> n8
  n8 --> n9
  n9 --> n5
  n9 --> n6
~~~

*Figure 13. New connections are directed to the remaining healthy endpoints.*

#### Flow 與 HTTP Keep-Alive

這類 Service Load Balancing 通常是在建立網路 Flow 或 Connection 時選擇後端，因此同一條連線上的 HTTP Request 可能持續使用相同的 Pod。例如 Client 透過 HTTP Keep-Alive 持續使用同一條 TCP Connection 時，後續請求可能仍然抵達原本的 Pod。如果該 Pod 發生故障，Kubernetes 更新轉送規則後，也不會因此自動將原本的 TCP Socket 移轉至其他 Pod。

### 3.2 Network-level Load Balancing: BGP and ECMP

在 Bare-metal Kubernetes 環境中，MetalLB 是提供 LoadBalancer Service 的常見方案之一。MetalLB 支援 Layer 2 與 BGP 等模式。其中，BGP Mode 可以讓多個 Kubernetes Node 向上游 Router 宣告相同的 Service IP。當 Router 支援 Equal-Cost Multi-Path（ECMP）時，便能同時使用多條等成本路徑。

~~~mermaid
flowchart TD
  n1["External Client"]
  n2["Upstream Router"]
  n3["ECMP"]
  n4["Node A"]
  n5["Service Backend A"]
  n6["Node B"]
  n7["Service Backend B"]
  n8["Node C"]
  n9["Service Backend C"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n3 --> n6
  n6 --> n7
  n3 --> n8
  n8 --> n9
  n4 -. Advertise Service IP .-> n2
  n6 -. Advertise Service IP .-> n2
  n8 -. Advertise Service IP .-> n2
~~~

*Figure 14. Multiple Kubernetes nodes advertise the same Service IP through BGP.*

Router 通常會根據封包 Header 中的來源位址、目的位址或 Port 等資訊計算 Hash，決定應該使用哪一條路徑。流量抵達 Kubernetes Node 後，再由 Service Data Plane 轉送至後端 Pod。假設 Node A 發生故障，Router 在 BGP Session 失效或收到 Route Withdrawal 後，會重新計算可用路徑。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["Router"]
  n3["Node B"]
  n4["Healthy Backend B"]
  n5["Node C"]
  n6["Healthy Backend C"]
  n7["Node A — Failed / Removed route"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n2 --> n5
  n5 --> n6
~~~

*Figure 15. ECMP paths are updated after a node failure.*

#### ECMP 路徑變動與既有連線

不過當 ECMP 的可用路徑集合改變時，部分既有 Flow 可能被重新映射至不同 Node。如果新 Node 沒有對應的連線轉送狀態，原本的連線就可能中斷。MetalLB 的官方文件也明確指出，BGP-based Load Balancing 在後端路徑集合變動時，可能造成大量既有連線中斷。支援 Resilient ECMP Hashing 的 Router 則有機會降低受影響的 Flow 數量。 [MetalLB BGP Mode 官方文件](https://metallb.io/concepts/bgp/)

BGP 與 ECMP 負責網路路徑的備援與分流，應用程式的連線狀態仍需要另外同步。

### 3.3 Infrastructure-level Load Balancing

如果 Kubernetes 部署在公有雲環境，通常可以直接使用雲端平台提供的 Managed Load Balancer。這類服務將入口的部署、健康檢查及流量分配交由基礎設施管理。應用程式不需要自行維護 VIP 宣告或外部 Router。

~~~mermaid
flowchart TD
  n1["External Client"]
  n2["Managed Load Balancer"]
  n3["LB Endpoint — AZ A"]
  n4["Pod A — AZ A"]
  n5["Pod B — AZ A"]
  n6["LB Endpoint — AZ B"]
  n7["Pod C — AZ B"]
  n8["Pod D — AZ B"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n3 --> n5
  n2 --> n6
  n6 --> n7
  n6 --> n8
  n3 -. Cross-zone routing .-> n7
  n6 -. Cross-zone routing .-> n4
~~~

*Figure 16. Infrastructure-level load balancing across availability zones.*

#### Amazon EKS

以 Amazon EKS 為例，可以透過 AWS Load Balancer Controller 整合 Application Load Balancer（ALB）或 Network Load Balancer（NLB）。

![AWS 官方架構圖，顯示使用者流量經由 Amazon Load Balancer 轉送至 Amazon EKS 叢集中的應用程式 Pod。](/images/aws-eks-load-balancer-controller.png)

*Figure 17. AWS 官方文件中的負載平衡架構圖，顯示外部流量如何透過 Load Balancer 抵達 EKS 中的應用程式 Pod。* [圖片來源 — Amazon EKS：Route internet traffic with AWS Load Balancer Controller](https://docs.aws.amazon.com/eks/latest/userguide/aws-load-balancer-controller.html)

兩者主要處理的流量層級有所不同：

| 類型 | 流量層級 | 常見用途 |
| --- | --- | --- |
| ALB | Layer 7 | HTTP、HTTPS、gRPC、Application Routing |
| NLB | Layer 4 | TCP、UDP、TLS 等傳輸層流量 |

Load Balancer 可以透過 Target Group Health Check 判斷後端是否正常，在使用 IP Target 的架構中，Load Balancer 可以直接將流量送往 Pod IP。使用 Instance Target 時，流量則會先抵達 Node，再經由 Kubernetes 網路機制轉送。

> 補: 
> 
> Managed Load Balancer 具有 HA，不代表後端一定具有 HA。如果所有 Pod 都集中在同一個 AZ，或者所有 Pod 都依賴同一個無備援的 Database，服務仍然可能因為後端故障而中斷。

### 3.4 Client-side Load Balancing

前面幾種方法都有一個共通點是 Client 將請求送往固定入口，再由中間元件決定應該使用哪個後端。Client-side Load Balancing 則將這個決策移至 Client。以 gRPC 搭配 Kubernetes Headless Service 為例，Client 可以透過 DNS Resolver 取得多個 Pod IP，並根據自身的 Load Balancing Policy 選擇後端。

~~~mermaid
flowchart TD
  n1["gRPC Client"]
  n2["Name Resolver"]
  n3["Headless Service DNS"]
  n4["Pod A, B, C IPs"]
  n5["Client-side Load Balancer"]
  n6["Pod A"]
  n7["Pod B"]
  n8["Pod C"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n2
  n2 -->|Address updates| n5
  n5 --> n6
  n5 --> n7
  n5 --> n8
~~~

*Figure 18. The client discovers service endpoints and performs load balancing locally.*

Headless Service 可以透過以下方式建立：

~~~yaml
apiVersion: v1
kind: Service
metadata:
  name: grpc-service
spec:
  clusterIP: None
  selector:
    app: grpc-server
  ports:
    - name: grpc
      port: 50051
      targetPort: 50051
~~~

#### gRPC Load Balancing Policy

Client 取得服務端點後，可以使用 gRPC 提供的 Load Balancing Policy。例如 round_robin 可以在可用的連線之間分配 RPC。pick_first 則會選擇可成功連線的端點，並持續使用該連線，直到需要重新選擇為止。因此 Headless Service 本身只是提供端點發現能力，是否形成 Active-Active 流量分配，取決於 Client 採用的策略。

Client-side Load Balancing 可以減少集中式 Proxy 的依賴，但也將端點更新、故障偵測及重新連線等責任分散至各個 Client。

### 3.5 Proxy-based Load Balancing

Service Mesh 讓應用程式附近的 Proxy 負責服務發現、流量選擇及故障處理。以 Istio 的 Envoy Proxy 為例，應用程式可以繼續透過原本的 Service Name 存取服務，而 Proxy 根據取得的端點資訊與 Traffic Policy 決定流量的目的地。

~~~mermaid
flowchart TD
  n1["Application A"]
  n2["Envoy Proxy"]
  n3["Backend A"]
  n4["Backend B"]
  n5["Mesh Control Plane"]
  n6["Backend C — Unhealthy / Outlier ejection"]
  n1 --> n2
  n2 --> n3
  n2 --> n4
  n5 -. Endpoint and policy updates .-> n2
~~~

*Figure 19. A service proxy excludes an unhealthy backend.*

除了基本的 Load Balancing，Service Mesh 也能提供更細緻的流量管理：

| 機制 | 功能 |
| --- | --- |
| Outlier Detection | 根據異常回應暫時排除特定端點 |
| Retry | 在符合條件時重新發送請求 |
| Timeout | 限制等待後端回應的時間 |
| Circuit Breaking | 限制連線、請求或等待佇列等資源 |
| Locality Routing | 優先使用鄰近區域的端點 |
| Weighted Routing | 依設定權重分配流量 |

#### Outlier Detection

例如某個 Pod 雖然仍被 Kubernetes 標記為 Ready，但實際上持續回傳 HTTP 503。Proxy 可以依據 Outlier Detection 設定，暫時將它從候選端點中排除。這種方法可以彌補 Readiness Probe 無法完整反映實際請求品質的情況。

#### Retry 與 Idempotency

不過 Retry 也可能讓同一筆操作被執行多次。假設後端已經完成付款處理，但在回傳 Response 前發生故障，Proxy 若直接將相同請求重新送往另一個 Pod，就可能造成重複扣款。因此流量層的 Retry 還需要配合應用層的 Idempotency 設計。

### 3.6 A Real-world Example: 5G NG-Flex

類似的 Active-Active 概念也出現在行動通訊系統中。在 5G Core Architecture 中，Access and Mobility Management Function（AMF）負責 UE 的註冊、移動性管理與相關控制平面訊號處理。透過 NG-Flex 架構，gNB 可以與多個 AMF 建立 N2 連線，而不同 AMF 可以同時服務不同 UE。

~~~mermaid
flowchart TD
  n1["UE 1"]
  n2["gNB"]
  n3["UE 2"]
  n4["UE 3"]
  n5["N2 / SCTP"]
  n6["AMF Set"]
  n7["AMF A"]
  n8["AMF B"]
  n9["AMF C"]
  n10["UDSF / Shared Context Store"]
  n1 --> n2
  n3 --> n2
  n4 --> n2
  n2 --> n5
  n5 --> n6
  n6 --> n7
  n6 --> n8
  n6 --> n9
  n7 -. Optional context storage .-> n10
  n8 -. Optional context storage .-> n10
  n9 -. Optional context storage .-> n10
~~~

*Figure 20. NG-Flex enables a gNB to connect to multiple AMFs.*

當其中一個 AMF 發生故障時，gNB 可以依照適用的選擇或重選程序，使用其他 AMF 處理受影響 UE 的後續訊號。但新的 AMF 是否可以直接延續原本的 UE 狀態，仍取決於 AMF Context Recovery、NAS Security Context 與其他相關程序。這個例子和 Kubernetes Service 的問題相似。流量選到新的服務 instance 後，接手者仍可能需要取得原本的服務狀態，才能延續故障前的工作。

## 4. Active-Backup Architectures

Active-Backup 架構在正常情況下會將特定流量或工作交給主要 instance，當主要 instance 失效時再由備援 instance 接手。這種模式適合需要明確服務所有權的系統，例如 Floating VIP、Single-writer Database 或需要單一 Leader 的 Controller。Active-Backup 可以在網路、DNS、Proxy、協調機制及應用程式等不同層級實現。

~~~mermaid
flowchart TD
  n1["Active-Backup"]
  n2["Address Failover"]
  n3["VIP / VRRP"]
  n4["Name Failover"]
  n5["DNS"]
  n6["Proxy Failover"]
  n7["HAProxy / NGINX"]
  n8["Routing Failover"]
  n9["BGP Route Preference"]
  n10["Role Failover"]
  n11["Leader Election"]
  n12["Application Failover"]
  n13["Application Operator"]
  n1 --> n2
  n2 --> n3
  n1 --> n4
  n4 --> n5
  n1 --> n6
  n6 --> n7
  n1 --> n8
  n8 --> n9
  n1 --> n10
  n10 --> n11
  n1 --> n12
  n12 --> n13
~~~

*Figure 21. Active-Backup failover mechanisms across different system layers.*

### 4.1 Floating Virtual IP

Floating VIP 是常見的網路入口備援方式。主要概念是讓多個節點都具備接管相同 Virtual IP（VIP）的能力，但正常情況下只有其中一個節點負責對外宣告該位址。以 MetalLB Layer 2 Mode 為例，Client 會透過 ARP 或 NDP 找到 Service IP 對應的網路介面位址。

~~~mermaid
flowchart TD
  n1["Normal Operation"]
  n2["Client — normal"]
  n3["VIP: 192.168.1.100 — normal"]
  n4["Node A — VIP Owner"]
  n5["Service Backends"]
  n6["Node B — Standby"]
  n7["After Node A Failure"]
  n8["Client — after"]
  n9["VIP: 192.168.1.100 — after"]
  n10["Node B — New VIP Owner"]
  n11["Node A — Failed"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n7 --> n8
  n8 --> n9
  n9 --> n10
  n10 --> n5
~~~

*Figure 22. Floating VIP ownership moves to another node without changing the Service IP.*

當 Node A 發生故障時，MetalLB 會重新決定負責宣告 Service IP 的節點。新的節點可以透過 Gratuitous ARP 或 Unsolicited Neighbor Advertisement 通知鄰近設備，更新 VIP 與 MAC Address 的對應關係。

~~~mermaid
sequenceDiagram
  participant C as Client / Gateway
  participant A as Node A
  participant B as Node B
  C->>A: Resolve VIP through ARP
  A->>C: VIP maps to MAC A
  C->>A: Service traffic
  Note over A:Node failure
  B->>B: Take over VIP advertisement
  B->>C: Gratuitous ARP
  C->>C: Update neighbor cache
  C->>B: Service traffic
~~~

*Figure 23. Neighbor cache update during Layer 2 failover.*

#### MetalLB L2 的限制

MetalLB L2 的入口頻寬可能受到單一節點限制，因為同一個 Service IP 的流量會集中到目前負責宣告的 Node。另外接管速度也受到故障偵測及 Client、Gateway 的 Neighbor Cache 更新行為影響。即使備援 Node 已經完成接管，尚未更新快取的設備仍可能將封包送往舊的 MAC Address。 類似的 Floating VIP 技術還包括 kube-vip、Keepalived／VRRP，以及部分雲端平台提供的 High Availability Virtual IP。 [MetalLB Layer 2 Mode 官方文件](https://metallb.io/concepts/layer2/)

Floating VIP 接管後仍使用原本的服務 IP，但舊節點的 Conntrack、NAT Mapping 或應用程式 TCP Socket 都需要額外的保存機制。因此 VIP 接管成功與既有連線能否存活，需要分開驗證。

#### Zenlayer HAVIP

在雲端環境中，VIP 能否順利移轉也取決於底層網路是否支援這種行為。以 Zenlayer Elastic Compute 的 HAVIP 為例，它會在指定 subnet 中保留一個可以由該 subnet 內 instance 接管的私有 IP，並提供 VIP 宣告所需的網路支援。實際由哪個 instance 持有位址，仍由 Keepalived／VRRP、kube-vip 等軟體決定。HAVIP 的位址範圍固定在建立時的 subnet，因此跨 subnet、AZ 或 Region 的切換還需要另外設計。 [Zenlayer HAVIP 官方文件](https://docs.console.zenlayer.com/welcome/elastic-compute/havip)

#### TR7 HA Clustering

TR7 的 HA Clustering 提供另一個同時處理 VIP 與狀態同步的例子。在 Active-Passive 模式中，一個節點持有服務 VIP，另一個節點等待接管，而 Active-Active 模式則可以把不同 VIP 分配到兩個節點，讓兩者平時都承接流量。它也能同步設定、Stick Table 與 Rate-limit Counter 等狀態，並依照 Link State 或 Gateway Reachability 決定是否切換，因此評估時需要一起確認 VIP 所有權、同步範圍與故障判定條件。 [TR7 HA Clustering 官方說明](https://tr7.uk/en/resources/features/ha-clustering)

### 4.2 DNS-based Failover

Floating VIP 保留的是同一個 IP Address。DNS Failover 則保留同一個服務名稱，並透過修改 DNS 回應，讓 Client 找到新的入口。假設一個服務具有兩個入口：

| Role | Endpoint |
| --- | --- |
| Primary | 192.0.2.10 |
| Backup | 192.0.2.20 |

Client 使用 service.example.com 存取服務。正常情況下，DNS 回傳 Primary 的位址。當 Health Check 判定 Primary 不可用時，新的 DNS 查詢便可以取得 Backup 的位址。

~~~mermaid
sequenceDiagram
  participant C as Client
  participant D as DNS Service
  participant H as Health Checker
  participant P as Primary Endpoint
  participant B as Backup Endpoint
  C->>D: Resolve service.example.com
  D->>C: Primary IP
  C->>P: Request
  P->>C: Response
  H->>P: Health check
  Note over H,P:No response
  H->>D: Mark primary unhealthy
  Note over C:Existing DNS cache may remain
  C->>D: Resolve after cache refresh
  D->>C: Backup IP
  C->>B: Request
  B->>C: Response
~~~

*Figure 24. DNS failover changes the endpoint associated with a stable service name.*

這種方法的優點是 Primary 與 Backup 不必位於同一個 Layer 2 Network，因而適合跨資料中心、跨叢集或跨 Region 的服務架構。

#### DNS 快取與既有連線

但 DNS Failover 的速度並不完全由 DNS Server 決定。Client、Operating System、Local Resolver 與 Recursive DNS Server 都可能快取先前的解析結果。因此即使 DNS Server 已經回傳新的 IP，部分 Client 仍可能在快取更新前使用舊入口。

此外 DNS Failover 只影響後續的名稱解析。已經建立的 TCP Connection 不會因為 DNS Record 改變而自動移轉。Amazon Route 53 Failover Routing 是這類架構的代表實作之一。

### 4.3 Proxy-based Failover

另一種常見做法是在 Client 與服務 instance 之間部署 Proxy，並由 Proxy 管理 Primary 與 Backup Backend。正常情況下，Proxy 將流量送往 Primary。當 Primary 不符合健康條件時，Proxy 改為使用 Backup。

~~~mermaid
flowchart TD
  n1["Normal Operation"]
  n2["Client — normal"]
  n3["Proxy — normal"]
  n4["Primary"]
  n5["Backup"]
  n6["After Primary Failure"]
  n7["Client — after"]
  n8["Proxy — after"]
  n9["Backup — Active"]
  n10["Primary — Failed"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n3 -.-> n5
  n6 --> n7
  n7 --> n8
  n8 --> n9
~~~

*Figure 25. Proxy-based failover keeps the frontend stable while changing the backend.*

#### HAProxy

以 HAProxy 為例，可以建立以下設定：

~~~haproxy
defaults
    mode http
    timeout connect 3s
    timeout client 30s
    timeout server 30s

frontend application
    bind *:8080
    default_backend application_backends

backend application_backends
    option httpchk GET /health

    server primary primary.default.svc.cluster.local:80 \
        check inter 1000 fall 2 rise 2

    server secondary backup.default.svc.cluster.local:80 \
        check inter 1000 fall 2 rise 2 backup
~~~

這裡的 Primary 與 Backup 可以分別對應不同的 Kubernetes Service。HAProxy 透過 Health Check 判斷主要後端是否可用，並在主要後端失效時使用標記為 backup 的服務。上述範例也透過 fall 和 rise 設定故障及恢復門檻，避免單次探測失敗便立即切換。

#### NGINX Backup Upstream

NGINX 也提供類似的 Backup Upstream：

~~~nginx
upstream application {
    server primary.default.svc.cluster.local:80
        max_fails=2 fail_timeout=5s;

    server backup.default.svc.cluster.local:80
        backup;
}
~~~

#### Proxy Layer 的高可用入口

這類 Proxy-based Failover 的特色是 Client 不需要重新取得 Service IP 或 DNS Record，Proxy 可以自行完成後端切換。不過如果整個系統只有一個 Proxy，Proxy 本身就會成為新的 SPOF。在 Kubernetes 中，可以部署多個 Proxy Replica，再透過 Managed Load Balancer 或 Floating VIP 提供高可用入口。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["Highly Available Entry"]
  n3["Proxy Replica A"]
  n4["Primary Backend"]
  n5["Proxy Replica B"]
  n6["Backup Backend"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n2 --> n5
  n5 --> n4
  n3 -. Backup path .-> n6
  n5 -. Backup path .-> n6
~~~

*Figure 26. An Active-Active proxy layer can provide Active-Backup backend selection.*

在這個混合 HA 架構中，Proxy 層採用 Active-Active，Backend 則採用 Active-Backup。

### 4.4 Routing-based Failover

除了使用 BGP ECMP 同時分配流量，也可以透過 Routing Policy，讓不同網路路徑具有不同的優先序。假設兩個 Gateway 都能到達相同的 Destination Prefix，但 Router 平時偏好 Gateway A。Gateway B 提供備援路徑，只有主要路徑消失後才被使用。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["Router"]
  n3["Primary Gateway"]
  n4["Destination Prefix"]
  n5["Backup Gateway"]
  n1 --> n2
  n2 -->|Preferred route| n3
  n3 --> n4
  n2 -. Backup route .-> n5
  n5 --> n4
~~~

*Figure 27. Routing policies prioritize one path and retain another as backup.*

#### BGP Route Preference 與 BFD

在 BGP 環境中，可以透過 Local Preference、AS Path 或其他適用的路由政策控制路徑選擇。當 Primary Gateway 的 BGP Session 中斷，或對應路由被撤回後，Router 便可以選擇剩餘的可用路徑。為了縮短網路路徑故障的偵測時間，也可以搭配 Bidirectional Forwarding Detection（BFD）。

| 比較項目 | BGP + ECMP | BGP Route Preference |
| --- | --- | --- |
| 正常情況 | 多條路徑同時使用 | 優先使用主要路徑 |
| 故障後 | 移除異常路徑 | 選擇備援路徑 |
| 主要目標 | 分流與路徑備援 | 路徑優先序與接管 |
| 常見模式 | Active-Active | Active-Backup |

BFD 可以協助偵測網路轉送路徑的異常，但不代表遠端應用程式一定正常。因此路由層備援仍可能需要搭配 Application Health Check。

### 4.5 Leader Election-based Failover

前面的案例主要由網路、DNS 或 Proxy 決定流量應該送往哪裡。但有些服務即使具有多個副本，也不能讓所有副本同時執行相同工作。例如一個負責定期執行排程的 Controller，如果三個副本同時執行相同的任務，可能造成重複建立資源或重複更新資料。這時可以透過 Leader Election，讓多個候選 instance 協調出一個 Leader。

#### Kubernetes Lease

Kubernetes 提供 coordination.k8s.io API Group，其中的 Lease Resource 可以用於服務 instance 之間的協調。

~~~mermaid
sequenceDiagram
  participant A as Pod A
  participant L as Kubernetes Lease
  participant B as Pod B
  participant C as Pod C
  A->>L: Acquire lease
  L->>A: Success
  loop Normal operation
  A->>L: Renew lease
  end
  Note over A:Pod failure
  Note over L:Lease renewal stops
  B->>L: Attempt to acquire lease
  C->>L: Attempt to acquire lease
  L->>B: Success
  L->>C: Conflict
  Note over B:New leader
  B->>B: Start leader-only operations
~~~

*Figure 28. A standby instance acquires leadership after the original leader fails.*

Leader Election 本身主要解決的是角色協調問題，不會自動更新 Service Endpoint。如果只有 Leader 能處理外部請求，應用程式或 Controller 還需要將 Leader 身分反映至對外的服務發現機制，例如：

- 由 Leader 提供符合角色條件的 Readiness 狀態。
- 由 Controller 更新 Service Selector 或 EndpointSlice。
- 讓 Client 或 Proxy 根據 Leader 資訊選擇後端。

#### Lease Expiration 與 Fencing

另外 Lease Expiration 不代表舊 Leader 一定已經停止執行。例如 Pod A 因為 Network Partition 無法繼續更新 Lease，但仍可存取 Database。此時 Pod B 取得新的 Leader 身分後，兩個 Pod 可能同時執行寫入操作。這種同時存在兩個寫入者的情況，就可能造成 Split-Brain。

對資料一致性有要求的服務，需要額外的 Fencing 機制，確保舊 Leader 即使仍在執行，也不能繼續進行受保護的操作。

### 4.6 Application-aware Failover

對有狀態服務而言，取得 Leader 身分可能只是接管流程的一部分。以 PostgreSQL 為例，當 Primary 發生故障時，備援 Replica 必須先具備足以接手的資料狀態，接著被提升為新的 Primary，Client 才能重新執行寫入操作。這種故障切換需要理解應用程式本身的狀態與角色。

~~~mermaid
flowchart TD
  n1["Application Client"]
  n2["Database Service"]
  n3["Primary"]
  n4["Standby"]
  n5["Application Controller"]
  n6["Primary unavailable?"]
  n7["Fence old primary"]
  n8["Select eligible replica"]
  n9["Promote new primary"]
  n10["Update service endpoint"]
  n1 --> n2
  n2 --> n3
  n3 -. Replication .-> n4
  n5 --> n6
  n6 --> n7
  n7 --> n8
  n8 --> n9
  n9 --> n10
  n10 --> n2
  n5 -. Monitor .-> n3
  n5 -. Check replication state .-> n4
~~~

*Figure 29. Application-aware failover coordinates state, role promotion and endpoint updates.*

Patroni、Redis Sentinel 及各種 Kubernetes Database Operator 都可以作為這類設計的參考，但不同工具對角色選舉、資料複寫與 Fencing 提供的保障並不完全相同。Application-aware Failover 通常需要處理以下流程：

1. 判斷目前的 Primary 是否失效。
2. 確認哪些 Replica 具備接管資格。
3. 防止舊 Primary 繼續執行衝突操作。
4. 將新的 Replica 提升為 Primary。
5. 更新服務端點或通知 Client。
6. 在舊 Primary 恢復後，處理重新加入與資料同步。

其中任何一個步驟處理不當，都可能導致資料遺失、雙重寫入或服務長時間中斷。因此這類系統需要同時確認備援 instance 能否接手，以及接管後的資料是否正確。

## 5. Beyond a Single Cluster

到目前為止，我們主要討論單一 Kubernetes Cluster 中的 Pod、Node 與服務入口故障。然而若故障範圍擴大至整個 Availability Zone，甚至整個 Cluster，原本的 HA 機制可能已經不足以維持服務。

### 5.1 Locality-based Failover

在跨 AZ 或跨 Cluster 的架構中，所有服務 instance 不一定需要平均分配每一筆請求。假設 Client A 位於 Zone A，Client B 位於 Zone B。正常情況下，兩者優先存取各自區域的服務，可以減少跨區網路延遲與流量成本。當本地服務無法提供服務時，再將流量切換至其他區域。

~~~mermaid
flowchart TD
  n1["Normal Operation"]
  n2["Client A"]
  n3["Zone A Service"]
  n4["Client B"]
  n5["Zone B Service"]
  n6["Zone A Service Failure"]
  n7["Zone A — Failed"]
  n1 --> n2
  n2 --> n3
  n1 --> n4
  n4 --> n5
  n6 --> n7
  n2 -. Cross-zone failover .-> n5
~~~

*Figure 30. Clients prefer local services and fall back to remote endpoints when necessary.*

#### Istio 與 Cilium 的 Locality 設定

Istio 提供 Locality Failover，讓 Proxy 根據 Region、Zone 或其他拓撲資訊選擇端點。Cilium Cluster Mesh 也提供 Service Affinity。例如將 Affinity 設定為 local 時，Global Service 可以優先使用本叢集的健康端點，全部不可用時再使用遠端叢集的端點。 [Cilium Service Affinity 官方文件](https://docs.cilium.io/en/stable/network/clustermesh/affinity/)

這類設計結合了 Active-Active 與 Active-Backup 的特性。整體系統中的各個區域平時都提供服務，而個別 Client 則優先使用主要區域，在故障後切換至備援區域。

### 5.2 Availability Zone Isolation and Zonal Shift

部分故障並不會使整個 Zone 完全停止運作。例如某個 AZ 可能發生嚴重的 Packet Loss 或網路延遲，但 Kubernetes Node 仍然回報 Ready，Pod 的 Readiness Probe 也可能偶爾成功。這類 Gray Failure 很難僅透過單一 Pod 的健康檢查正確判斷。一種處理方式是直接將異常 Zone 從服務流量中隔離。

~~~mermaid
flowchart TD
  n1["Incoming Traffic"]
  n2["Service Entry"]
  n3["AZ B"]
  n4["Healthy Pods — B"]
  n5["AZ C"]
  n6["Healthy Pods — C"]
  n7["AZ A — Impaired"]
  n8["Existing Pods"]
  n9["Recovery Controller"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n2 --> n5
  n5 --> n6
  n7 --> n8
  n9 -. Update eligible endpoints .-> n2
  n9 -. Restrict new scheduling .-> n7
~~~

*Figure 31. Traffic is shifted away from an impaired availability zone.*

Amazon EKS 與 Application Recovery Controller（ARC）整合的 Zonal Shift，就是這類技術的一個例子。啟動 Zonal Shift 後，EKS 可以調整叢集內的流量轉送，使服務使用未受影響 AZ 的端點。系統也會限制新工作負載排程至受影響的 AZ。這個過程不需要先等待所有故障區域中的 Pod 被重新建立。

不過 Zonal Shift 能否真正維持服務，仍然取決於其他 AZ 是否具有足夠容量，以及應用程式是否已事先分散部署。AWS 官方文件也建議在啟用前，驗證叢集能否在減少一個 AZ 的情況下正常運作。 對外 Load Balancer、資料儲存及其他相依元件的跨區切換，也需要依照各自的機制另外考量。 [Amazon EKS Zonal Shift 官方文件](https://docs.aws.amazon.com/eks/latest/userguide/zone-shift.html)

### 5.3 Multi-Cluster Service Discovery and Failover

單一 Kubernetes Cluster 可以透過多個 Node 和 AZ 提供高可用性，但仍存在 Cluster-level Failure 的可能。例如錯誤的 CNI 設定、全域網路政策、叢集層級的部署錯誤，都可能同時影響大量工作負載。Multi-Cluster Architecture 將服務部署在多個 Kubernetes Cluster，讓另一個 Cluster 有機會在主要 Cluster 異常時接手。

~~~mermaid
flowchart TD
  n1["External Client"]
  n2["Global Traffic Management"]
  n3["Cluster A Gateway"]
  n4["Service — Cluster A"]
  n5["Application Pods — Cluster A"]
  n6["Cluster B Gateway"]
  n7["Service — Cluster B"]
  n8["Application Pods — Cluster B"]
  n9["Cross-cluster Service Discovery"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n2 --> n6
  n6 --> n7
  n7 --> n8
  n4 -.-> n9
  n9 -.-> n7
~~~

*Figure 32. A service is deployed across multiple Kubernetes clusters.*

跨叢集 HA 通常需要處理兩種流量。外部 Client 進入叢集時，可以透過 Global Load Balancer 或 DNS-based Traffic Management 選擇健康叢集。不同 Cluster 中的 Service-to-Service Communication，則需要額外的服務發現與跨叢集網路機制。常見技術包括：

| 技術 | 主要功能 |
| --- | --- |
| Istio Multi-Cluster | 跨叢集服務發現與 Mesh Traffic Management |
| Cilium Cluster Mesh | 跨叢集網路與服務負載平衡 |
| Multi-Cluster Services API | 定義跨叢集服務的匯出與發現方式 |
| Global Load Balancer | 選擇健康的叢集入口 |
| DNS Failover | 根據服務健康狀態更新解析結果 |

#### Multi-Cluster Services API

Kubernetes Multi-Cluster Services API 使用 ServiceExport 與 ServiceImport 等資源，描述跨叢集的服務資訊。Cilium 等實作可以在此基礎上提供相應的流量轉送能力。但僅完成跨叢集服務發現，並不能保證資料與應用狀態也能跨叢集恢復。如果兩個 Cluster 仍然依賴同一個 Database，該 Database 也必須納入整體 HA 設計。

### 5.4 Multi-Region HA and Disaster Recovery

當 HA 的範圍從 Cluster 擴大至 Region 時，系統需要面對更大的網路延遲、資料複寫成本及一致性問題。一種常見設計是讓 Region A 提供主要服務，Region B 維持備援工作負載及資料副本。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["Global Traffic Management"]
  n3["Primary Endpoint"]
  n4["Primary Kubernetes Cluster"]
  n5["Primary Database"]
  n6["Standby Endpoint"]
  n7["Standby Kubernetes Cluster"]
  n8["Replica Database"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n2 -. Regional failover .-> n6
  n6 --> n7
  n7 --> n8
  n5 -. Cross-region replication .-> n8
~~~

*Figure 33. A regional standby deployment with cross-region data replication.*

當 Region A 發生故障時，除了需要切換外部流量，Region B 還可能需要提升資料庫角色、擴充工作負載容量及恢復相關設定。這時可以透過兩個指標描述系統的恢復目標：

| 指標 | 定義 |
| --- | --- |
| Recovery Time Objective（RTO） | 可接受的服務恢復時間目標 |
| Recovery Point Objective（RPO） | 可接受的資料恢復時間點差距 |

#### RTO 與 RPO 的取捨

例如 RTO 為 5 分鐘，表示系統應在故障後 5 分鐘內恢復必要的服務能力。RPO 為 30 秒，表示設計上最多可接受恢復至故障前約 30 秒的資料狀態。同步跨 Region 複寫可能降低 RPO，但也可能增加寫入延遲。非同步複寫可以降低正常情況下的寫入成本，卻需要接受故障時可能遺失尚未完成複寫的資料。

因此跨 Region HA 需要從服務需求出發，在延遲、成本、資料一致性及恢復目標之間取得平衡。

## 6. High Availability for Stateful Services

前面介紹的 HA 機制，大多能在原本的 instance 失效後，將流量導向其他健康 instance。但 Stateful Service 還需要處理流量切換後的狀態恢復。假設 Pod A 正在處理某個使用者的 Session，而 Session Context 儲存在 Pod A 的記憶體中。當 Pod A 發生故障，即使 Kubernetes 成功將流量導向 Pod B，Pod B 也不會知道原本的 Session Context。

這時，我們需要先區分狀態的種類

| 狀態類型 | 例子 |
| --- | --- |
| Network State | TCP Socket、Sequence Number、NAT Mapping |
| Application State | User Session、UE Context、Transaction State |
| Persistent Data | Database Record、File、Persistent Volume |
| Process State | 程序記憶體、Register、執行位置 |
| Work State | Job Progress、Message Offset、Checkpoint |

不同種類的狀態，需要不同的保存與恢復機制。

### 6.1 State Replication and Shared State Store

處理 Application State 最常見的方式有兩種：將狀態同步至其他 instance，或將狀態移出應用程式本身，存放在共享的儲存層。

#### State Replication

~~~mermaid
flowchart TD
  n1["Client"]
  n2["Primary Pod"]
  n3["Local State A"]
  n4["Standby Pod"]
  n5["Local State B"]
  n1 --> n2
  n2 --> n3
  n2 -. State replication .-> n4
  n4 --> n5
  n1 -. After failover .-> n4
~~~

*Figure 34. State replication between primary and standby instances.*

在這種架構中，每個 instance 維護自己的狀態。Primary 在正常運作期間，將必要的狀態變更同步至 Standby。根據狀態同步的方式，可以進一步分成 Synchronous Replication 與 Asynchronous Replication。

~~~mermaid
sequenceDiagram
  participant C as Client
  participant P as Primary
  participant S as Standby
  rect rgb(235, 241, 250)
  Note over C,S:Synchronous Replication
  C->>P: Write state
  P->>S: Replicate state
  S->>P: Replication acknowledged
  P->>C: Success
  end
  rect rgb(235, 245, 235)
  Note over C,S:Asynchronous Replication
  C->>P: Write state
  P->>C: Success
  P->>S: Replicate state later
  end
~~~

*Figure 35. Synchronous and asynchronous state replication.*

同步複寫通常需要在特定副本確認寫入後，才向 Client 回傳成功。這可以降低已確認資料在故障後遺失的風險，但也會增加正常寫入操作的延遲。非同步複寫則允許 Primary 先完成本地寫入，再將資料同步至 Standby。若 Primary 在複寫完成前發生故障，Standby 可能缺少最近的狀態，這段尚未同步的資料差距稱為 Replication Lag。

#### Shared State Store

另一種方式是將狀態外部化，例如將 User Session 儲存在 Redis 或 Database，而不是保留在個別 Pod 的記憶體中。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["Kubernetes Service"]
  n3["Pod A"]
  n4["Shared State Store"]
  n5["Pod B"]
  n6["Pod C"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n2 --> n5
  n5 --> n4
  n2 --> n6
  n6 --> n4
~~~

*Figure 36. Multiple application instances access a shared state store.*

當 Pod A 發生故障時，Pod B 可以根據 Session ID，從 Shared State Store 取得原本的 Session Context。這種做法讓應用程式的 Compute Layer 更容易水平擴充，也減少了 Pod 與狀態之間的綁定。應用程式的狀態依賴也隨之移至 Shared State Store，因此儲存層本身的可用性需要一起考量。如果所有 Pod 都依賴同一個 Redis Instance，而該 Redis 沒有任何備援，Shared State Store 就會成為整個應用程式的新 SPOF。

| 比較項目 | State Replication | Shared State Store |
| --- | --- | --- |
| 狀態存放位置 | 各個 instance  | 外部儲存層 |
|  instance 間耦合程度 | 通常較高 | 通常較低 |
| 故障接管方式 | 使用已複寫的狀態 | 從共享儲存層讀取 |
| 主要效能成本 | 複寫流量與同步延遲 | 遠端儲存存取延遲 |
| 主要風險 | Replication Lag、狀態不一致 | 儲存層成為瓶頸或 SPOF |

實際系統也可以同時採用兩種方式。例如 Application Pods 使用 Shared Database，而 Database 本身再透過 State Replication 提供 HA。

### 6.2 Consensus, Quorum and Fencing

當系統存在多個可以接手服務的 instance 時，如何確認哪一份狀態是正確的？又該如何避免兩個 instance 同時修改同一份資料？這些問題涉及分散式系統中的 Consensus。以採用 Raft 類型共識機制的三節點 Replicated State Machine 為例，一個正常運作的 Leader 可以將操作複寫至 Followers，並在符合協定的多數決提交條件後，將操作視為已提交。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["Leader"]
  n3["Follower A"]
  n4["Follower B — Unreachable"]
  n5["Majority reached?"]
  n6["Yes — Commit entry"]
  n7["Respond to client"]
  n8["No — Cannot commit"]
  n1 --> n2
  n2 -->|Replicate log entry| n3
  n2 -.-> n4
  n3 --> n5
  n2 --> n5
  n5 --> n6
  n6 --> n7
  n5 --> n8
~~~

*Figure 37. A three-member consensus group can tolerate one unavailable member.*

對採用多數決的共識系統而言，Quorum 通常為：

$$
Q=\left\lfloor\frac{N}{2}\right\rfloor+1
$$

其中，`N` 為成員數量。

| 成員數量 | Majority Quorum | 可容忍的成員故障數 |
| --- | --- | --- |
| 1 | 1 | 0 |
| 2 | 2 | 0 |
| 3 | 2 | 1 |
| 4 | 3 | 1 |
| 5 | 3 | 2 |
| 7 | 4 | 3 |

以上以成員固定、採多數決的 Crash Fault 模型為前提。這也是許多分散式系統偏好使用三個或五個成員的原因。從三個成員增加至四個，並不會增加可容忍的成員故障數量。

#### Network Partition and Split-Brain

Network Partition 比單純的 Node Crash 更難處理，因為失聯的節點可能仍然正常執行。

~~~mermaid
flowchart TD
  n1["Minority Partition"]
  n2["Old Leader"]
  n3["Reject stale writes"]
  n4["Protected Resource"]
  n5["Majority Partition"]
  n6["New Leader"]
  n7["Valid writes"]
  n8["Follower"]
  n1 --> n2
  n2 --> n3
  n3 -.-> n4
  n5 --> n6
  n6 --> n7
  n7 --> n4
  n5 --> n8
~~~

*Figure 38. Fencing prevents an isolated former leader from modifying a protected resource.*

在這個例子中，原本的 Leader 因為網路分割而無法與其他成員溝通。多數成員可以根據共識協定選出新的 Leader，但舊 Leader 可能尚未意識到自己已失去角色。若兩者都能直接存取同一個外部資源，就可能產生衝突。

Fencing 是用來處理這類問題的技術。例如每次取得 Leader 角色時，可以配置一個單調遞增的 Fencing Token，而資源端只允許具有有效 Token 的操作。

|  instance  | Fencing Token | 寫入結果 |
| --- | --- | --- |
| Old Leader | 101 | Rejected |
| New Leader | 102 | Accepted |

重點在於被保護的資源必須實際檢查 Token。單純讓新的 Leader 取得更大的數字，並不能阻止舊 Leader 繼續操作。Raft、Paxos 等共識協定負責協調分散式成員的共同狀態，而 Fencing 則可以將角色所有權的保障延伸至外部資源。

### 6.3 Persistent Storage High Availability

在 Kubernetes 中，有狀態應用通常使用 Persistent Volume（PV）與 Persistent Volume Claim（PVC）保存資料。Persistent Volume 可以讓資料的生命週期不完全依賴 Pod，但它不一定能承受儲存節點或 Availability Zone 的故障。假設 Pod A 掛載了一個 Persistent Volume。當 Node A 發生故障時，Kubernetes 嘗試在 Node B 建立替代 Pod，但如果原本的 Volume 無法在 Node B 掛載，應用程式仍然不能恢復服務。

~~~mermaid
flowchart TD
  n1["Node A — Failed"]
  n2["Original Pod"]
  n3["Persistent Volume"]
  n4["Node B"]
  n5["Replacement Pod"]
  n6["Storage Backend"]
  n7["Replica A"]
  n8["Replica B"]
  n9["Replica C"]
  n1 --> n2
  n2 -. Previous attachment .-> n3
  n4 --> n5
  n5 -->|Reattach| n3
  n3 --> n6
  n6 --> n7
  n6 --> n8
  n6 --> n9
~~~

*Figure 39. Application recovery depends on the availability of persistent storage.*

這裡至少存在三個不同的恢復問題：

| 問題 | 需要處理的機制 |
| --- | --- |
| Pod 在哪裡重新建立？ | Scheduler、Controller |
| Volume 能否重新掛載？ | CSI、Volume Attachment、Topology |
| Volume 內的資料是否仍然存在？ | Storage Replication、Snapshot、Backup |

#### Storage Replication 與 Volume Attachment

分散式儲存方案，例如 Longhorn 或 Rook/Ceph，可以根據配置將資料複寫至多個儲存節點。公有雲提供的 Block Storage 則需要注意 Volume 的拓撲限制。例如具有 Zonal Attachment 限制的 Volume 通常不能直接掛載至其他 AZ 的 Node，除非使用支援跨區存取或資料恢復的額外機制。另外若舊 Node 只是失聯而非真正關機，強制在其他 Node 掛載相同 Volume 也可能造成資料損毀，因此儲存層還需要處理 Attachment Ownership 與 Fencing。

#### StatefulSet 的保障範圍

StatefulSet 提供穩定的 Pod Identity 與 Storage Association，Database Replication 與資料一致性則需要由應用程式或儲存系統實作。因此即使部署了三個 StatefulSet Replica，也需要另外設定資料同步機制。

### 6.4 Connection-level Failover

到目前為止，大部分 HA 技術都可以讓 Client 重新存取服務，但通常無法直接保留原本的 TCP Connection。為什麼不能只將同一個 VIP 或 IP Address 移轉至其他 Pod，就讓原本的 TCP Connection 繼續使用？因為一條已建立的 TCP Connection 除了來源與目的 IP、Port 之外，還包含許多傳輸層狀態：

- TCP Sequence Number 與 Acknowledgement Number。
- 尚未確認的傳送資料。
- 接收緩衝區及重傳緩衝區。
- Flow Control、Window Size 與其他 TCP 參數。
- Socket State。

若故障的是 NAT Gateway 或 Load Balancer，還可能涉及 Conntrack Entry 與 NAT Mapping。這些狀態並不會因為 IP Address 被另一個節點接管而自動出現。

~~~mermaid
flowchart TD
  n1["Traditional Service Failover"]
  n2["Client — service"]
  n3["Pod A — Failed"]
  n4["New TCP connection"]
  n5["Pod B"]
  n6["Original TCP connection lost"]
  n7["Connection-level Failover"]
  n8["Client — connection"]
  n9["Same logical TCP connection"]
  n10["Instance B"]
  n11["Instance A — Failed"]
  n12["Previously replicated socket state"]
  n1 --> n2
  n2 --> n3
  n2 --> n4
  n4 --> n5
  n3 --> n6
  n7 --> n8
  n8 --> n9
  n9 --> n10
  n11 -.-> n12
  n12 --> n10
~~~

*Figure 40. Traffic failover and connection-level failover provide different recovery guarantees.*

在傳輸層 HA 的研究中，有一些方法嘗試將 Connection State 同步至其他 instance，讓備援 instance 能在故障後接續原本的連線。

#### HA/TCP（NSDI 2025）

2025 年發表於 USENIX NSDI 的論文 HA/TCP: A Reliable and Scalable Framework for TCP Network Functions，提出一個針對 Layer 7 Network Functions 的連線移轉與故障接管 Framework。HA/TCP 透過 Replicated Socket Interface，讓應用程式能使用額外的 TCP State Replication 機制，降低自行實作傳輸層狀態同步的複雜度。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["Active Network Function"]
  n3["Replicated Socket A"]
  n4["Backup Network Function"]
  n5["Replicated Socket B"]
  n6["Transport state synchronization"]
  n7["Connection migration / failover"]
  n1 --> n2
  n2 --> n3
  n4 --> n5
  n3 -.-> n6
  n6 -.-> n5
  n1 -.-> n7
  n7 --> n4
~~~

*Figure 41. Conceptual illustration of replicated sockets for connection-level HA.*

論文展示了在其測試環境中，100 Gbps Network Function 的 Client Throughput 降幅可低至 0.2%，並展示了包含網路延遲在內的 38 μs Connection Migration 結果。 這裡的 38 μs 是論文特定的連線移轉量測結果，不能直接視為包含故障偵測在內的完整 Kubernetes Failover Time。相關概念也曾出現在 2001 年的 Fine-Grained Failover Using Connection Migration，該研究探討如何透過連線移轉與應用狀態同步，減少故障對既有服務連線的影響。除了 TCP State Replication，其他值得延伸了解的技術包括： [HA/TCP 論文](https://www.usenix.org/conference/nsdi25/presentation/gu)

| 技術 | 保護範圍 |
| --- | --- |
| Conntrack Synchronization | 防火牆、NAT 等網路轉送狀態 |
| TCP State Replication | 傳輸層 Socket 與 Connection State |
| SCTP Multihoming | 同一 Association 中的多條網路路徑 |
| QUIC Connection Migration | 支援的端點位址或網路路徑變動 |
| Application-level Reconnection | 重新建立連線並恢復應用狀態 |

這些技術保護的範圍並不相同。例如 SCTP Multihoming 可以在同一個 SCTP Endpoint 的某條路徑失效時使用其他路徑，但不會因此自動讓另一個獨立的 AMF 程序接手原本的 Association。對一般 Kubernetes 應用而言，重新連線並恢復 Session 通常比完整同步 TCP Socket 更容易實現。但對需要維持大量長時間連線的 Network Function，Connection-level Failover 仍是值得研究的方向。

### 6.5 Application and Process-level Checkpoint/Restore

Checkpoint/Restore 會定期保存應用程式的執行狀態，讓有狀態服務在故障後，能從最近一次保存的狀態繼續執行。

#### Application-level Checkpoint

Application-level Checkpoint 通常由應用程式自行決定需要保存哪些資訊。例如一個需要處理 10,000 筆資料的背景工作，可以每處理 100 筆便保存一次進度。若應用程式在處理到第 3,250 筆時失效，就可以從最近一次完成的 Checkpoint，也就是第 3,200 筆附近重新開始，而不需要從第一筆重新執行。

#### Process-level Checkpoint

Process-level Checkpoint 則嘗試由作業系統或 Container Runtime 保存程序的執行狀態。

~~~mermaid
sequenceDiagram
  participant P as Running Container
  participant S as Checkpoint Storage
  participant O as Recovery Operator
  participant R as Replacement Container
  loop Periodic checkpoint
  P->>S: Save process state
  end
  Note over P:Node failure
  O->>O: Detect failure
  O->>R: Prepare replacement workload
  O->>S: Retrieve latest checkpoint
  S->>O: Checkpoint data
  O->>R: Restore process state
  Note over R:Resume from checkpoint
~~~

*Figure 42. A replacement container restores execution from a previously saved checkpoint.*

Linux 上的 Checkpoint/Restore in Userspace（CRIU）可以保存及恢復支援的程序執行狀態。Kubernetes 也提供 Kubelet Checkpoint API，自 v1.30 起進入 Beta，可以透過支援此功能的 Container Runtime 建立 Container Checkpoint。 不過目前不能僅依靠這個 API，就假設 Kubernetes 已具備完整的自動跨節點 Checkpoint Failover。Checkpoint 的傳輸、儲存、還原及外部資源協調仍需要額外機制。 [Kubelet Checkpoint API 官方文件](https://kubernetes.io/docs/reference/node/kubelet-checkpoint-api/)

#### Kubernetes Operator 與 CRIU（SRDS 2023）

2023 年發表於 IEEE SRDS 的研究 Transparent Fault Tolerance for Stateful Applications in Kubernetes with Checkpoint/Restore，設計了一套結合 Kubernetes Operator 與 CRIU 的故障恢復方法。系統透過定期保存 Container Checkpoint，在 Node 發生故障後，於其他 Node 還原最近一次保存的狀態。研究也分析了 Checkpoint 所造成的 CPU、Memory、Network Overhead，以及故障後的中斷時間與恢復品質。 [SRDS 2023 論文](https://ktfoerster.github.io/paper/2023-srds.pdf)

#### Checkpoint Frequency 與外部狀態

Checkpoint Frequency 是這類架構的重要設計參數。

~~~mermaid
flowchart TD
  n1["Higher frequency"]
  n2["Checkpoint · Checkpoint · Checkpoint"]
  n3["Failure / Lost work — shorter interval"]
  n4["Lower frequency"]
  n5["Checkpoint"]
  n6["Failure / Lost work — longer interval"]
  n1 --> n2
  n2 --> n3
  n4 --> n5
  n5 --> n6
~~~

*Figure 43. Checkpoint frequency affects the amount of work that may need to be repeated.*

較頻繁的 Checkpoint 可以減少故障後需要重新執行的工作，但也會增加正常運作期間的資源負擔。反過來說較低的 Checkpoint Frequency 雖然能降低平時的成本，但故障後可能需要回到更早的狀態。此外即使程序成功恢復，外部 Database Transaction、遠端網路連線及其他系統資源也不一定能回到相同時間點。因此 Process Restore 仍然需要考慮外部狀態的一致性。

## 7. High Availability for Asynchronous Workloads

前面主要討論 Client 與服務 instance 之間的同步請求。但在實際的微服務架構中，許多工作會透過 Message Queue 或 Event Streaming Platform 非同步執行。例如使用者提交一筆影片轉檔、Email 寄送或報表產生請求後，API Server 可能只負責將工作放入 Message Broker，再由背景 Consumer 執行。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["API Service"]
  n3["Message Broker"]
  n4["Consumer A"]
  n5["Result Store"]
  n6["Consumer B"]
  n7["Consumer C"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n3 --> n6
  n6 --> n5
  n3 --> n7
  n7 --> n5
~~~

*Figure 44. An asynchronous workload architecture.*

在這類系統中，即使 Consumer 發生故障，API Server 也可能仍然正常接收請求。因此除了服務入口的 HA，我們還需要確保 Broker 與 Consumer 的故障不會導致已接受的工作遺失。

### 7.1 Message Broker High Availability

Message Broker 本身也需要備援。若所有等待處理的工作都儲存在單一 Broker，該 Broker 發生故障後，即使 Consumer 仍然正常運作，也可能無法取得工作。常見做法是透過 Broker Replication，將 Queue 或 Partition 的資料分散至多個節點。

~~~mermaid
flowchart TD
  n1["Producer"]
  n2["Broker Leader"]
  n3["Consumer A"]
  n4["Consumer B"]
  n5["Broker Follower A"]
  n6["Broker Follower B"]
  n1 --> n2
  n2 --> n3
  n2 --> n4
  n2 -. Replication .-> n5
  n2 -. Replication .-> n6
  n5 -. After leader promotion .-> n3
  n5 -. After leader promotion .-> n4
~~~

*Figure 45. Broker replication protects queued work against broker failures.*

#### Broker Replication 與訊息確認

例如 RabbitMQ Quorum Queue 採用基於 Raft 的複寫機制，而 Kafka 則透過 Partition Replica 維護資料副本。除了 Broker Replication，Producer 也需要確認訊息是否已被系統接受。若 Producer 在訊息尚未成功保存前就向使用者回傳成功，Broker 發生故障時仍可能造成工作遺失。

### 7.2 RabbitMQ: Message Redelivery

假設 Consumer A 從 RabbitMQ 取得一筆工作，但在完成前發生故障。如果使用 Manual Acknowledgement，Consumer 應在工作完成後才回傳 ACK。當 Consumer 的 Channel 或 Connection 關閉時，尚未確認的訊息可以重新進入 Queue，並由其他 Consumer 接手。 [RabbitMQ Consumer Acknowledgements 官方文件](https://www.rabbitmq.com/docs/confirms)

~~~mermaid
sequenceDiagram
  participant P as Producer
  participant R as RabbitMQ
  participant A as Consumer A
  participant B as Consumer B
  P->>R: Publish message
  R->>A: Deliver message
  A->>A: Start processing
  Note over A:Failure before acknowledgement
  R->>R: Detect connection loss
  R->>R: Requeue unacknowledged message
  R->>B: Redeliver message
  B->>B: Process message
  B->>R: ACK
~~~

*Figure 46. RabbitMQ redelivers an unacknowledged message after consumer failure.*

這種機制讓工作不必綁定在某個特定 Consumer 上。不過 RabbitMQ 無法單憑 ACK 判斷應用程式的業務操作是否已經完成。例如 Consumer A 可能已經寄出 Email，但尚未回傳 ACK 就發生故障。RabbitMQ 將訊息重新投遞給 Consumer B 後，Consumer B 可能再次寄出相同的 Email。

因此 Message Redelivery 可以減少工作遺失，但仍需要由應用程式處理重複執行問題。

### 7.3 Kafka: Consumer Group Rebalancing

Kafka 使用另一種工作接管方式。Kafka Topic 可以包含多個 Partition，而同一個 Consumer Group 中的 Consumer 會依照 Assignment Strategy 分配 Partition。當其中一個 Consumer 發生故障後，Group Coordinator 可以觸發 Rebalancing，將原本屬於該 Consumer 的 Partition 重新分配給其他 Consumer。

~~~mermaid
flowchart TD
  n1["Before Failure"]
  n2["Partition 0 — before"]
  n3["Consumer A"]
  n4["Partition 1 — before"]
  n5["Consumer B"]
  n6["Partition 2 — before"]
  n7["Consumer C"]
  n8["Consumer A Failure"]
  n9["After Rebalancing"]
  n10["Partition 0 — after"]
  n11["Partition 1 — after"]
  n12["Partition 2 — after"]
  n13["Committed Offsets"]
  n14["Resume consumption"]
  n1 --> n2
  n2 --> n3
  n1 --> n4
  n4 --> n5
  n1 --> n6
  n6 --> n7
  n8 --> n9
  n9 --> n10
  n10 --> n5
  n9 --> n11
  n11 --> n5
  n9 --> n12
  n12 --> n7
  n13 -.-> n14
~~~

*Figure 47. Kafka partitions are reassigned when a consumer leaves the group.*

#### Committed Offset 與重複處理

新的 Consumer 可以根據已提交的 Offset，決定從哪個位置開始繼續消費。假設 Consumer A 已處理 Offset 100 至 109 的資料，但最近一次提交的 Offset 指向下一筆待處理的 Offset 105。當 Consumer A 發生故障後，接手的 Consumer 可能從 Offset 105 重新執行。這代表 Offset 105 至 109 可能被重複處理。RabbitMQ 與 Kafka 在工作接管上有不同的抽象方式：

| 比較項目 | RabbitMQ | Kafka |
| --- | --- | --- |
| 工作分配單位 | Message Delivery | Partition |
| 工作完成紀錄 | Consumer ACK | Committed Offset |
| Consumer 故障後 | Requeue / Redelivery | Consumer Group Rebalancing |
| 恢復位置 | 尚未確認的訊息 | 最近已提交的 Offset |
| 重複執行風險 | 存在 | 存在 |

兩者都可以支援工作接管，但不能僅依靠 Broker 機制，就假設所有外部業務操作都只會執行一次。

### 7.4 Idempotency and Work Recovery

假設 Consumer 的工作是建立一筆訂單。若同一個 Message 被重新投遞，我們希望 Consumer 不會因此建立兩筆相同訂單。一種常見做法是為每筆工作配置唯一的 Idempotency Key。

Consumer 執行操作時，將這個 Key 與業務結果一起保存。之後若收到相同的 Key，便可以確認該操作是否已經完成。

~~~mermaid
flowchart TD
  n1["Receive message"]
  n2["Idempotency Key: task-001"]
  n3["Begin database transaction"]
  n4["Key already processed?"]
  n5["Yes — Skip duplicate operation"]
  n6["Complete processing"]
  n7["ACK / Commit Offset"]
  n8["No — Execute business operation"]
  n9["Save result and idempotency key"]
  n10["Commit transaction"]
  n11["Failure before commit"]
  n12["Rollback and redelivery"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n5 --> n6
  n6 --> n7
  n4 --> n8
  n8 --> n9
  n9 --> n10
  n10 --> n6
  n11 --> n12
  n12 --> n1
~~~

*Figure 48. Transactional deduplication prevents repeated database operations.*

#### Database Transaction 與外部操作

在這個例子中，業務操作與去重紀錄需要受到相同的原子性保障。例如透過 Database Transaction 及 Unique Constraint，避免多個 Consumer 同時處理同一個 Idempotency Key。如果業務操作是呼叫外部付款服務或 Email API，就不能單純依靠本地 Database Transaction 保證外部操作不會重複執行。此時可能需要外部服務提供 Idempotency API，或者另外設計 Transactional Outbox 等機制。

#### Delivery Semantics

常見的訊息處理語意可以分為：

| Delivery Semantics | 說明 |
| --- | --- |
| At-most-once | 訊息可能遺失，但不重複投遞 |
| At-least-once | 訊息可以重新投遞，但可能被處理多次 |
| Exactly-once | 在明確定義的處理範圍與條件下，操作效果只發生一次 |

對非同步工作而言，HA 的目標不只是 Consumer 能否重新運作，更重要的是已經被系統接受的工作能否正確完成。

## 8. Failure Isolation and Resilience

截至目前，我們介紹的多數 HA 技術，都假設故障發生後仍有其他健康 instance 可以接手。但在分散式系統中，一個局部故障可能透過流量轉移、資源競爭或服務依賴，逐漸影響其他原本正常運作的元件。

假設某個 Node 發生故障，原本的流量被重新分配至剩餘 Pod。若這些 Pod 無法承受額外負載，就可能開始出現 Timeout。Client 偵測到 Timeout 後重新發送請求，進一步增加系統負載。原本只影響一個 Node 的故障，最後可能演變成整個服務無法使用，這類故障逐漸擴散的現象稱為 Cascading Failure。

### 8.1 Bulkhead and Cell-based Architecture

#### Bulkhead Pattern

Bulkhead Pattern 的概念來自船舶的水密隔艙。即使某個隔艙進水，其他隔艙仍能保持正常，避免整艘船因局部損壞而沉沒。在軟體系統中，也可以透過資源隔離降低類似的故障擴散風險。例如不同服務可以使用獨立的 Thread Pool、Connection Pool、Queue 或 Compute Resource，避免單一服務耗盡所有共享資源。

#### Cell-based Architecture

Cell-based Architecture 則將這個概念延伸至更大的系統範圍，將應用程式分成多個相對獨立的 Cell，每個 Cell 負責特定使用者或工作負載。

~~~mermaid
flowchart TD
  n1["Clients"]
  n2["Request Router"]
  n3["Tenant Group A"]
  n4["Cell A"]
  n5["Application Service — A"]
  n6["Compute Resources — A"]
  n7["Database A"]
  n8["Tenant Group B"]
  n9["Cell B"]
  n10["Application Service — B"]
  n11["Compute Resources — B"]
  n12["Database B"]
  n13["Tenant Group C"]
  n14["Cell C"]
  n15["Application Service — C"]
  n16["Compute Resources — C"]
  n17["Database C"]
  n18["Cell A Failure"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n5 --> n6
  n6 --> n7
  n2 --> n8
  n8 --> n9
  n9 --> n10
  n10 --> n11
  n11 --> n12
  n2 --> n13
  n13 --> n14
  n14 --> n15
  n15 --> n16
  n16 --> n17
  n18 -.-> n4
~~~

*Figure 49. Cell-based architecture limits the blast radius of a failure.*

假設系統服務 30,000 名使用者，並將使用者平均分配至三個獨立 Cell。當其中一個 Cell 發生故障時，理想情況下只有該 Cell 所負責的 10,000 名使用者受到影響。其他 Cell 可以繼續正常提供服務。

需要注意的是，Cell-based Architecture 主要解決的是 Blast Radius，也就是故障的影響範圍。受影響 Cell 的使用者是否能轉移至其他 Cell，仍取決於資料是否共享、剩餘容量及系統的路由設計。因此 Fault Isolation 與 Failover 是可以互相搭配的兩種技術，但兩者處理的問題不同。

### 8.2 Overload Protection and Cascading Failure

回到前面的 Static Stability 範例。當一個 AZ 發生故障後，剩餘兩個 AZ 需要承接原本由三個 AZ 處理的流量。若剩餘容量不足，服務可能進入以下循環：

~~~mermaid
flowchart TD
  n1["Node / AZ Failure"]
  n2["Traffic Redistribution"]
  n3["Remaining Pods Overloaded"]
  n4["Increased Latency"]
  n5["Request Timeout"]
  n6["Client Retries"]
  n7["Additional Traffic"]
  n8["Rate Limiting"]
  n9["Load Shedding / Backpressure"]
  n10["Retry Budget / Backoff / Jitter"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n5 --> n6
  n6 --> n7
  n7 --> n3
  n8 -.-> n2
  n9 -.-> n3
  n10 -.-> n6
~~~

*Figure 50. A local failure can trigger a cascading failure through overload and retries.*

為了避免這種情況，系統通常需要額外的 Overload Protection。

| 技術 | 運作方式 |
| --- | --- |
| Rate Limiting | 限制進入系統的請求速率 |
| Load Shedding | 當系統過載時，主動拒絕無法及時處理的請求 |
| Backpressure | 要求上游減少資料或工作的傳送速度 |
| Circuit Breaker | 限制對異常依賴服務的呼叫或資源使用 |
| Timeout | 限制單次操作可以等待的時間 |
| Exponential Backoff | 逐步延長失敗後的重試間隔 |
| Jitter | 在重試間隔加入隨機變化 |
| Retry Budget | 限制重試所能產生的額外流量 |

#### Load Shedding

Load Shedding 會在系統過載時主動拒絕部分請求，讓剩餘資源能繼續處理可承受的工作。如果所有請求都進入系統，可能造成資源耗盡，讓原本可以成功處理的請求也一起失敗。假設系統目前最多能穩定處理 1,000 RPS，而實際流量增加至 1,500 RPS。若系統接受全部請求，可能因為 Queue 持續累積，最終造成大量 Timeout。

透過 Load Shedding，系統可以提早拒絕部分無法處理的請求，讓剩餘請求有機會在合理時間內完成。Amazon Builders' Library 的 Using load shedding to avoid overload 以及 Google SRE Book 的 Addressing Cascading Failures 都討論了這類可靠性問題。

#### Retry Storm

另一個容易被忽略的問題是多層 Retry。假設一筆請求依序經過 Gateway、Service A、Service B，而每一層都允許失敗後額外重試兩次。當各層的重試都達到上限時，最下游服務最多可能收到 27 次操作嘗試，計算方式如下。

$$
(1+2)^3=27
$$

~~~mermaid
flowchart TD
  n1["Original Request"]
  n2["Gateway — 3 attempts"]
  n3["Service A — 3 attempts per request"]
  n4["Service B — 3 attempts per request"]
  n5["Downstream Dependency — Up to 27 attempts"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
~~~

*Figure 51. Independent retries at multiple service layers can amplify downstream traffic.*

這個數字描述的是各層 Retry 疊加且都達到上限時的放大效果，實際嘗試次數仍取決於故障情況。因此設定 Retry Policy 時，需要一起考量整條服務路徑中各個元件的重試行為。

### 8.3 Graceful Degradation

某些應用程式即使無法提供完整功能，仍然可以維持核心服務。以電商平台為例，使用者瀏覽商品頁面時，系統可能同時呼叫 Product Service、Recommendation Service 與 Inventory Service。如果 Recommendation Service 發生故障，商品頁面不一定需要跟著停止運作。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["Product Page"]
  n3["Product Service"]
  n4["Product Information"]
  n5["Return Product Page"]
  n6["Inventory Service"]
  n7["Inventory Information"]
  n8["Recommendation Service"]
  n9["Recommendation available?"]
  n10["Yes — Personalized Recommendations"]
  n11["No — Cached recommendations or hide recommendation section"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n2 --> n6
  n6 --> n7
  n7 --> n5
  n2 --> n8
  n8 --> n9
  n9 --> n10
  n10 --> n5
  n9 --> n11
  n11 --> n5
~~~

*Figure 52. Optional features can be degraded without interrupting core functionality.*

當推薦服務無法使用時，應用程式可以顯示快取結果，或暫時隱藏推薦區域，讓使用者仍然可以瀏覽商品。這種做法稱為 Graceful Degradation。常見方式包括：

- 使用 Cached Response。
- 對非必要功能提供 Fallback。
- 暫時停用高成本功能。
- 優先處理重要請求。
- 提供唯讀模式。

設計 Graceful Degradation 時，需要先辨識哪些功能對使用者而言是必要的，哪些功能可以暫時中斷。如果故障的是付款或授權驗證等關鍵服務，就不應為了維持表面上的可用性而跳過必要的資料一致性或安全檢查。

### 8.4 Dependency High Availability

最後 HA 設計需要回到完整的服務依賴關係。Kubernetes 應用程式可能依賴 DNS、Ingress、CNI、Service Data Plane、Database、Cache 與 Message Broker 等元件。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["DNS Resolution"]
  n3["External Load Balancer"]
  n4["Ingress / Gateway"]
  n5["Service Data Plane"]
  n6["Application Pods"]
  n7["Database"]
  n8["Cache"]
  n9["Message Broker"]
  n10["Persistent Storage"]
  n11["CNI / Pod Networking"]
  n12["Kubernetes Control Plane"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n5 --> n6
  n6 --> n7
  n6 --> n8
  n6 --> n9
  n6 --> n10
  n11 -. Network dependency .-> n6
  n12 -. Endpoint reconciliation .-> n5
  n12 -. Scheduling and reconciliation .-> n6
  n12 -. Volume management .-> n10
~~~

*Figure 53. Application availability depends on multiple infrastructure and application components.*

某些元件的故障不一定會立即中斷所有現有流量。例如 Kubernetes API Server 暫時無法使用時，已建立的 Service Data Plane 規則可能仍然可以正常轉送流量。但如果此時又有 Pod 發生故障，系統可能無法正常更新 Endpoint 或建立新的 Pod。這就是 Control Plane Availability 與 Data Plane Availability 的差異。

| 相依元件 | 故障可能造成的影響 |
| --- | --- |
| CoreDNS | 新的服務名稱解析失敗 |
| Ingress / Gateway | 外部流量無法進入服務 |
| Service Data Plane | Service 流量無法正常轉送 |
| CNI | Pod 之間的網路連線異常 |
| Kubernetes Control Plane | 排程、端點更新與資源協調受阻 |
| Database | 資料讀寫操作失敗 |
| Cache | Session 遺失或後端負載增加 |
| Message Broker | 工作無法提交或消費 |
| Storage | 有狀態應用無法讀取持久化資料 |

在設計應用程式 HA 時，應該確認的不只是每個元件的副本數量，也包括這些元件之間是否共享相同的故障範圍。例如 Application Pod、Database Replica 與 DNS Replica 即使各自有三個副本，但若全部部署在同一個 AZ，仍可能受到同一個區域故障影響。

#### kubeadm Control Plane HA

如果是透過 kubeadm 自行建立叢集，官方 HA 指南以三個以上的 Control Plane Node 為基礎，並在多個 kube-apiserver 前方配置 TCP Load Balancer。這個入口會把請求送往可用的 API Server，而 kubeadm 的 `controlPlaneEndpoint` 需要與入口位址一致。etcd 則有 Stacked 與 External 兩種配置，前者讓 etcd Member 與 Control Plane 元件共用節點，後者將 etcd 部署在獨立節點上，因此兩種配置需要的基礎設施與故障範圍也不同。 [kubeadm HA 官方指南](https://kubernetes.io/docs/setup/production-environment/tools/kubeadm/high-availability/)

#### HAProxy、Keepalived 與元件角色

Mirantis 的 MCP Q4'18 架構文件展示了 HAProxy 與 Keepalived 的搭配方式，由 HAProxy 將 API 請求分配給多個 kube-apiserver，再由 Keepalived 管理 Proxy 入口的 VIP。在該架構中，API Server 可以同時處理請求，而 kube-scheduler 與 kube-controller-manager 各自透過 Leader Election 決定執行工作的 instance。這份文件描述的是舊版 MCP 配置，頁面也已標示自 MCP 2019.2.5 起停止支援其中的 Kubernetes 元件，引用時需要保留這個版本背景。 [Mirantis MCP Q4'18 架構文件](https://docs.mirantis.com/mcp/q4-18/mcp-ref-arch/kubernetes-cluster-plan/kubernetes-ha.html)

## 9. Evaluating High Availability Through Failure Injection

部署多個副本、設定 Load Balancer，並不能直接證明系統已經具備 HA。要驗證 HA，最直接的方式是主動引入故障，觀察系統如何偵測異常、選擇接手者，以及恢復服務。以下設計一套實驗環境，分別驗證前面介紹的 HA 機制。

### 9.1 Experimental Environment

建立一個具有三個 Worker Node 的 Kubernetes Cluster，並將三個 Application Pod 分散於不同節點。入口採用 MetalLB L2，另外部署 HAProxy 作為 Proxy-based Failover 的對照組。

~~~mermaid
flowchart TD
  n1["Load Generator — HTTP / TCP Client"]
  n2["MetalLB Service VIP"]
  n3["Current VIP Owner"]
  n4["Kubernetes Service"]
  n5["Application Pod A — Worker Node A"]
  n6["Application Pod B — Worker Node B"]
  n7["Application Pod C — Worker Node C"]
  n8["HAProxy Endpoint"]
  n9["Primary Service"]
  n10["Backup Service"]
  n11["Fault Injection"]
  n12["Prometheus / Grafana"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n4 --> n6
  n4 --> n7
  n1 --> n8
  n8 --> n9
  n8 -. Backup path .-> n10
  n11 -.-> n5
  n1 -. Metrics .-> n12
~~~

*Figure 54. Proposed experimental environment for evaluating service failover.*

實驗環境包含以下元件：

| Component | Purpose |
| --- | --- |
| Kubernetes | 執行及管理應用工作負載 |
| Three Worker Nodes | 建立獨立的 Node Failure Domain |
| MetalLB L2 | 驗證 Floating VIP Failover |
| HAProxy | 驗證 Primary／Backup Backend Failover |
| HTTP Load Generator | 持續產生請求並記錄成功率 |
| Long-lived TCP Client | 驗證既有連線是否存活 |
| Prometheus / Grafana | 收集及呈現服務指標 |
| Chaos Mesh | 注入 Pod、Network 等故障 |

Application 可以提供一個簡單的 HTTP Endpoint，回傳目前的 Pod Name、Request ID 與 Timestamp，讓 Client 能辨識每一筆請求由哪個 Pod 處理。例如：

~~~json
{
  "pod": "application-7d9c8b6f4c-x2k7p",
  "request_id": "req-000123",
  "timestamp": "2026-12-08T08:00:00Z"
}
~~~

除了 HTTP Request，也可以建立長時間維持的 TCP 或 WebSocket Connection，避免只驗證新連線的恢復能力。

### 9.2 Experiment 1: Pod Failure

第一個實驗驗證 Kubernetes Service 原生的端點更新及後端流量切換。在正常運作的情況下，Client 持續向 Service 發送請求，再終止其中一個 Application Pod。

~~~bash
kubectl delete pod <pod-name>
~~~

這個指令主要模擬正常的 Pod 刪除流程。若要驗證突發程序故障，可以再透過 Chaos Mesh 等方式注入 Process Kill 或 Container Failure，與計畫性終止分開比較。同時監控 EndpointSlice 的更新：

~~~bash
kubectl get endpointslices \
  -l kubernetes.io/service-name=application \
  -w
~~~

~~~mermaid
sequenceDiagram
  participant C as Client
  participant S as Service Data Plane
  participant A as Pod A
  participant B as Pod B
  participant K as Kubernetes Controller
  C->>S: Request
  S->>A: Forward request
  A->>C: Response
  Note over A:Pod failure
  K->>K: Detect endpoint failure
  K->>S: Update endpoint information
  C->>S: New connection
  S->>B: Forward request
  B->>C: Response
  K->>K: Reconcile desired replicas
  K->>K: Create replacement Pod
~~~

*Figure 55. Proposed observation points during a backend Pod failure.*

這個實驗需要區分兩個時間點：

- Service 恢復正常處理請求的時間。
- Deployment 恢復至原本副本數量的時間。

只要剩餘 Pod 仍能承接流量，Service 就可能在新 Pod 建立之前恢復正常運作。

### 9.3 Experiment 2: Floating VIP Owner Failure

第二個實驗將故障範圍擴大至負責對外宣告 VIP 的 Node。正常情況下，Client 透過同一個 Service IP 持續存取服務。接著停止目前負責宣告 VIP 的 Node，觀察其他 Node 是否接手相同 IP。

~~~mermaid
sequenceDiagram
  participant C as Client
  participant A as Current VIP Owner
  participant B as Backup Node
  participant M as MetalLB Speakers
  C->>A: Send request to Service VIP
  A->>C: Response
  Note over A:Node failure
  M->>M: Detect unavailable node
  M->>B: Determine new VIP ownership
  B->>C: Gratuitous ARP / NDP update
  C->>B: Send request to same VIP
  B->>C: Response
~~~

*Figure 56. Proposed observation points during VIP ownership transfer.*

可以透過下列工具觀察 MAC Address 與 Neighbor Cache 的變化：

~~~bash
ip neigh show
~~~

也可以透過 tcpdump 擷取 ARP 封包，觀察 VIP 接管時的位址宣告。

~~~bash
sudo tcpdump -ni eth0 arp
~~~

若使用 IPv6，則需要觀察對應的 Neighbor Discovery 封包。這個實驗需要記錄：

- 原本負責宣告 VIP 的 Node。
- 故障後接手 VIP 的 Node。
- Neighbor Cache 更新時間。
- 故障期間失敗的請求數量。
- 新連線恢復時間。
- 既有連線是否中斷。

即使 VIP 已經完成接管，仍不能直接判定原本的 TCP Connection 是否成功保留，因此應將兩項結果分開呈現。

### 9.4 Experiment 3: Proxy Primary/Backup Failover

第三個實驗使用 HAProxy，比較由 Proxy 負責切換後端時的行為。正常情況下，所有請求都由 Primary Backend 處理。當 Primary Backend 發生故障後，HAProxy 根據 Health Check 判定其不可用，再將後續請求送往 Backup。

~~~mermaid
sequenceDiagram
  participant C as Client
  participant H as HAProxy
  participant P as Primary Backend
  participant B as Backup Backend
  C->>H: Request
  H->>P: Forward request
  P->>H: Response
  H->>C: Response
  Note over P:Backend failure
  loop Until failure threshold
  H->>P: Health check
  Note over H,P:Failed
  end
  H->>H: Mark primary unavailable
  C->>H: New request
  H->>B: Forward request
  B->>H: Response
  H->>C: Response
~~~

*Figure 57. Proposed observation points during proxy-based failover.*

可以調整 HAProxy 的 Health Check 參數，觀察不同設定對故障切換的影響。

| Parameter | Experiment Variables |
| --- | --- |
| Health Check Interval | 500 ms、1 s、2 s |
| Failure Threshold | 1、2、3 次 |
| Recovery Threshold | 1、2、3 次 |
| Backend Timeout | 不同逾時設定 |

較短的檢查間隔與較低的失敗門檻，可能縮短 Failure Detection Time，但也可能增加誤判與頻繁切換的機會。除了故障接管，也可以重新啟動 Primary Backend，觀察 HAProxy 是否自動 Failback，以及回切時是否造成新的請求失敗。

### 9.5 Experiment 4: Leader Election Failure

第四個實驗驗證應用程式層級的角色接管。建立三個具有 Leader Election 能力的 Pod，並使用 Kubernetes Lease 協調 Leader 角色。可以透過以下指令觀察 Lease 狀態：

~~~bash
kubectl get lease application-leader -w
~~~

終止目前的 Leader 後，觀察剩餘 Pod 取得 Lease 的時間，以及新的 Leader 何時開始執行工作。

~~~mermaid
flowchart TD
  n1["Leader A"]
  n2["Leader failure"]
  n3["Lease expires"]
  n4["Leader election"]
  n5["New Leader B"]
  n6["Resume leader-only workload"]
  n7["Standby B"]
  n8["Standby C"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n5 --> n6
  n7 -.-> n4
  n8 -.-> n4
~~~

*Figure 58. Proposed leader election recovery timeline.*

#### Network Partition

除了 Leader Crash，還需要考慮 Network Partition。例如可以阻斷 Leader 與 Kubernetes API Server 之間的通訊，但保留其與 Database 之間的連線，觀察舊 Leader 是否仍然執行受保護的寫入操作。這個情境可以驗證 Leader Election 與 Fencing 是否真正協同運作。

### 9.6 Experiment 5: Connection and Session Continuity

前面的實驗主要驗證新請求是否可以成功抵達服務，但對長時間連線而言，還需要觀察故障前已經建立的 Connection。假設 Client 在故障前維持 100 條長時間 TCP Connection，並在每條連線上持續傳輸資料。當 Node 或 Pod 發生故障後，分別記錄：

| 指標 | 說明 |
| --- | --- |
| Surviving Connections | 不需要重新建立的連線數量 |
| Disconnected Connections | 發生 Reset 或 Timeout 的連線數量 |
| Reconnection Time | Client 成功重新建立連線的時間 |
| Session Recovery | 重新連線後是否能延續原本的 Session |
| Data Loss | 傳輸或應用狀態是否遺失 |

Connection Survival Rate 可以定義為：

$$
CSR=\frac{N_{\text{surviving}}}{N_{\text{established}}}\times100\%
$$

其中：

- $N_{\text{established}}$：故障前已建立且納入觀察的連線數量。
- $N_{\text{surviving}}$：故障後在指定觀察期間不需要重新建立的連線數量。

舉例來說若故障前共有 100 條連線，其中 40 條能在故障後持續使用，則 Connection Survival Rate 為 40%。其他 60 條連線即使全部成功重新建立，也只能表示 Reconnection 成功，而不是原本的 Connection 被保留。

### 9.7 Extended Failure Scenarios

除了直接關閉 Pod 或 Node，也可以透過 Chaos Engineering 模擬其他類型的故障。

| Failure Scenario | Verification Target |
| --- | --- |
| Pod Crash | Endpoint Exclusion |
| Node Crash | Service Failover / Rescheduling |
| BGP Session Loss | Routing Convergence |
| Network Partition | Split-Brain Prevention |
| Packet Loss | Failure Detection Accuracy |
| High Latency | Timeout / Retry Policy |
| CPU Overload | Load Shedding |
| DNS Failure | Service Discovery Resilience |
| Rolling Update | Graceful Termination |
| Consumer Failure | Message Redelivery |
| Storage Failure | State Recovery |
| Availability Zone Failure | Zonal Isolation |
| Cluster Failure | Multi-Cluster Failover |

Chaos Mesh 是 Kubernetes 上常見的故障注入工具，可以用於模擬部分 Pod、Network、DNS 與資源壓力情境。這些故障並不需要全部在同一套環境中執行。例如 BGP Failover 需要適當的 Router 環境，AZ Failure 與 Multi-Cluster Failover 則需要另外配置相應的基礎設施。故障演練的目的，是確認系統在預期的 Failure Model 下仍能符合服務需求。

### 9.8 Evaluation Metrics

為了比較不同 HA 機制，可以將故障恢復過程拆成數個階段。

~~~mermaid
flowchart TD
  n1["Normal Operation"]
  n2["Failure Occurs — t0"]
  n3["Failure Detected — t1"]
  n4["Failover Completed — t2"]
  n5["Service Restored — t3"]
  n6["Capacity Restored — t4"]
  n1 --> n2
  n2 -->|Detection| n3
  n3 -->|Failover| n4
  n4 -->|Recovery| n5
  n5 -->|Capacity recovery| n6
~~~

*Figure 59. Different phases of service recovery.*

#### Failure Detection Time

$$
T_{\text{detection}}=t_1-t_0
$$

Failure Detection Time 表示故障發生後，系統需要多少時間判斷元件已經不可用。

#### Failover Time

$$
T_{\text{failover}}=t_2-t_1
$$

Failover Time 表示系統偵測故障後，需要多少時間完成流量或服務角色的接管。

#### Service Recovery Time

$$
T_{\text{recovery}}=t_3-t_0
$$

Service Recovery Time 表示從故障發生到服務重新符合指定可用條件所需的時間。Service Recovery 的判定條件應事先定義。例如可以設定為連續 10 秒的請求成功率達到 99%，而不是僅以第一筆成功請求作為恢復完成的依據。

#### Request Failure Rate

$$
FR=\frac{N_{\text{failed requests}}}
{N_{\text{total requests}}}\times100\%
$$

Request Failure Rate 表示觀察期間內失敗請求占總請求數的比例。除了這個比例，也需要觀察 P95／P99 Latency，因為服務可能仍然回傳成功，但請求完成時間已超出使用者可以接受的範圍。

~~~mermaid
flowchart TD
  n1["Illustrative service recovery timeline"]
  n2["Successful request rate — Normal Operation"]
  n3["Failure Occurs"]
  n4["Service Restored"]
  n5["Capacity Restored"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
~~~

*Figure 60. Conceptual illustration of service availability during failure and recovery. Not measured experimental data.*

完整的評估可以使用以下指標：

| Category | Metrics |
| --- | --- |
| Failure Detection | Failure Detection Time、False Positive Rate |
| Traffic Availability | Failover Time、Recovery Time、Request Failure Rate |
| Performance | P95 / P99 Latency、Successful Throughput |
| Connection | Connection Survival Rate、Reconnection Time |
| Session | Session Recovery Rate、State Consistency |
| Data | State Loss、Replication Lag |
| Workload | Work Completion Rate、Duplicate Execution Rate |
| Capacity | Remaining Capacity、Capacity Recovery Time |

評估時可以依照服務需求選擇指標。例如 Stateless HTTP API 可能主要關注 Request Success Rate 與 Recovery Time。具有長時間連線的 Network Function 則可能需要額外評估 Connection Survival Rate 與 Session Recovery。

## 10. Conclusion: Choosing the Right HA Architecture

Kubernetes 提供了許多實現高可用性的基礎能力，包括副本管理、服務發現、端點更新與故障恢復。但這些能力主要解決 Kubernetes 本身可以觀察及管理的資源狀態。當服務涉及外部網路入口、長時間連線、應用狀態或分散式資料一致性時，仍然需要搭配其他 HA 技術。

### 10.1 Comparison of HA Mechanisms

回顧本文介紹的不同做法，可以依照故障切換的執行者與保護範圍進行比較。

| HA Mechanism | Failover Decision | Architecture | Protected Resource |
| --- | --- | --- | --- |
| Kubernetes Service | Service Data Plane | Active-Active | Backend Reachability |
| BGP + ECMP | Router | Active-Active | Network Paths |
| Multi-AZ Load Balancer | Load Balancer | Active-Active | Service Entry |
| Client-side LB | Client | Active-Active 等 | Backend Endpoints |
| Service Mesh | Proxy | Active-Active / Backup | Service Traffic |
| Floating VIP | VIP Advertisement Mechanism | Active-Backup | Service IP |
| DNS Failover | DNS Service | Active-Backup | Service Name |
| Proxy Failover | Proxy | Active-Backup | Backend Access |
| Routing Failover | Router | Active-Backup | Preferred Network Path |
| Leader Election | Coordination Mechanism | Active-Backup | Service Ownership |
| Application Failover | Application / Operator | 多種 | Application Role |
| Locality Failover | Client / Proxy | Hybrid | Local Service Access |
| Zonal Shift | Recovery Controller | Isolation | AZ Failure Domain |
| Multi-Cluster HA | Global LB / Mesh | Active-Active / Backup | Cluster Availability |
| State Replication | Replication Mechanism | 多種 | Application State |
| Shared State Store | Application / Storage | 多種 | Shared Session State |
| Distributed Storage | Storage System | 多種 | Persistent Data |
| Consensus / Fencing | Distributed Coordination | 多種 | Consistent Ownership |
| Connection Migration | Transport Framework | 多種 | Existing Connections |
| Checkpoint/Restore | Recovery Controller | Recovery | Execution State |
| Message Redelivery | Message Broker | Recovery | Unfinished Messages |
| Consumer Rebalancing | Group Coordinator | Recovery | Partition Ownership |
| Cell-based Architecture | Request Router | Isolation | Blast Radius |
| Static Stability | Capacity Planning | Redundancy | Remaining Capacity |
| Graceful Degradation | Application | Degradation | Core Functionality |

這些技術可以依照不同層級的需求搭配使用。一個實際的 Kubernetes 應用程式，可以同時使用 Active-Active Load Balancer、Active-Active Application Pods、Primary-Standby Database，以及透過 Message Queue 實現背景工作的故障恢復。

### 10.2 Choosing HA Based on Service Requirements

選擇 HA 架構前，可以先定義服務需要承受哪些故障，以及故障後必須保留哪些能力，再決定適合的工具與機制。

~~~mermaid
flowchart TD
  n1["What must survive a failure?"]
  n2["Service Traffic"]
  n3["Traffic architecture"]
  n4["Active-Active"]
  n5["Service / BGP / LB / Mesh"]
  n6["Active-Backup"]
  n7["VIP / DNS / Proxy / Routing"]
  n8["Existing Connection"]
  n9["Transport State Replication"]
  n10["Connection Migration"]
  n11["Application State"]
  n12["Shared State Store"]
  n13["State Replication"]
  n14["Consensus / Fencing"]
  n15["Unfinished Work"]
  n16["Message Queue"]
  n17["Checkpoint / Restore"]
  n18["Idempotency / Deduplication"]
  n19["Large Failure Domain"]
  n20["Multi-AZ / Multi-Cluster"]
  n21["Static Stability"]
  n22["Fault Isolation"]
  n23["Failure Injection and Validation"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n3 --> n6
  n6 --> n7
  n1 --> n8
  n8 --> n9
  n9 --> n10
  n1 --> n11
  n11 --> n12
  n11 --> n13
  n11 --> n14
  n1 --> n15
  n15 --> n16
  n15 --> n17
  n15 --> n18
  n1 --> n19
  n19 --> n20
  n19 --> n21
  n19 --> n22
  n1 -.-> n23
~~~

*Figure 61. Selecting HA mechanisms based on service recovery requirements.*

例如對一個 Stateless REST API 而言，以下配置可能已經可以滿足其可用性需求：

~~~mermaid
flowchart TD
  n1["Client"]
  n2["Multi-AZ Load Balancer"]
  n3["Kubernetes Service"]
  n4["Stateless Pod A"]
  n5["Stateless Pod B"]
  n6["Stateless Pod C"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n3 --> n5
  n3 --> n6
~~~

*Figure 62. A basic HA architecture for a stateless application.*

但如果應用程式需要維持使用者 Session、背景工作及持久化資料，就可能需要更完整的架構。

~~~mermaid
flowchart TD
  n1["Client"]
  n2["Highly Available Entry"]
  n3["Proxy A"]
  n4["Kubernetes Service"]
  n5["Application Pod A"]
  n6["Proxy B"]
  n7["Application Pod B"]
  n8["Application Pod C"]
  n9["Shared Session Store"]
  n10["Primary Database"]
  n11["Standby Database"]
  n12["Replicated State Storage"]
  n13["Replicated Message Broker"]
  n14["Consumer A"]
  n15["Consumer B"]
  n16["Monitoring and Failure Detection"]
  n17["Failover Controller"]
  n1 --> n2
  n2 --> n3
  n3 --> n4
  n4 --> n5
  n2 --> n6
  n6 --> n4
  n4 --> n7
  n4 --> n8
  n5 --> n9
  n7 --> n9
  n8 --> n9
  n5 --> n10
  n7 --> n10
  n8 --> n10
  n10 -. Replication .-> n11
  n11 --> n12
  n10 --> n12
  n5 --> n13
  n7 --> n13
  n8 --> n13
  n13 --> n14
  n13 --> n15
  n16 --> n17
  n17 -. Promotion / Fencing .-> n11
~~~

*Figure 63. Combining multiple HA mechanisms to protect traffic, application state, persistent data and asynchronous work.*

在這套架構中，每一個 HA 機制都負責不同的問題：

| Layer | HA Strategy |
| --- | --- |
| External Entry | Multi-AZ LB / Floating VIP |
| Proxy Layer | Active-Active Replicas |
| Application Layer | Kubernetes Service + Distributed Pods |
| Session Layer | Shared and Replicated State Store |
| Data Layer | Primary-Standby Database |
| Workload Layer | Replicated Broker + Multiple Consumers |
| Coordination Layer | Leader Election / Fencing |
| Infrastructure Layer | Failure Domain Isolation + Spare Capacity |

回到文章最初的問題，如果一個 Kubernetes Node 發生故障，服務是否仍然可用？這取決於故障影響了哪一個元件，以及系統是否已經為該元件準備相應的恢復機制。

如果故障的是入口，需要重新建立流量可達性。如果故障的是後端 Pod，需要重新分配流量。如果服務涉及長時間連線，則需要處理連線及 Session 的延續。如果有尚未完成的工作，還需要確保工作可以恢復，且不會因重新執行而產生錯誤結果。

規劃副本數量與 HA 機制時，需要回到服務在故障後仍要維持的能力。

## 11. References

### 11.1 Kubernetes and Cloud-native Technologies

| Reference | Related Topics |
| --- | --- |
| [Kubernetes — Service](https://kubernetes.io/docs/concepts/services-networking/service/) | Service Discovery、Service Types |
| [Kubernetes — EndpointSlices](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/) | Endpoint Management |
| [Kubernetes — Virtual IPs and Service Proxies](https://kubernetes.io/docs/reference/networking/virtual-ips/) | kube-proxy、Traffic Policies |
| [Kubernetes — Liveness, Readiness and Startup Probes](https://kubernetes.io/docs/concepts/configuration/liveness-readiness-startup-probes/) | Health Check |
| [Kubernetes — Topology Spread Constraints](https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/) | Failure Domain |
| [Kubernetes — Pod Disruptions](https://kubernetes.io/docs/concepts/workloads/pods/disruptions/) | PDB |
| [Kubernetes — Pod Lifecycle](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/) | Graceful Termination |
| [Kubernetes — Leases](https://kubernetes.io/docs/concepts/architecture/leases/) | Leader Election |
| [Kubernetes — StatefulSets](https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/) | Stateful Workloads |
| [Kubernetes — Persistent Volumes](https://kubernetes.io/docs/concepts/storage/persistent-volumes/) | Persistent Storage |
| [Kubernetes — Kubelet Checkpoint API](https://kubernetes.io/docs/reference/node/kubelet-checkpoint-api/) | Checkpoint/Restore |
| [Kubernetes — Creating Highly Available Clusters with kubeadm](https://kubernetes.io/docs/setup/production-environment/tools/kubeadm/high-availability/) | Control Plane HA、API Server Load Balancer、etcd Topology |
| [Kubernetes Multi-Cluster Services API](https://github.com/kubernetes-sigs/mcs-api) | Multi-Cluster Service Discovery |
| [Gateway API](https://gateway-api.sigs.k8s.io/) | Gateway、Traffic Management |

### 11.2 Networking and Failover Technologies

| Reference | Related Topics |
| --- | --- |
| [MetalLB — Layer 2 Mode](https://metallb.io/concepts/layer2/) | Floating VIP |
| [MetalLB — BGP Mode](https://metallb.io/concepts/bgp/) | BGP、ECMP |
| [kube-vip](https://kube-vip.io/docs/) | Kubernetes Virtual IP |
| [Keepalived](https://www.keepalived.org/documentation/user-guide/) | VRRP |
| [Zenlayer HAVIP](https://docs.console.zenlayer.com/welcome/elastic-compute/havip) | High Availability Virtual IP、Subnet 內的位址接管 |
| [TR7 — HA Clustering](https://tr7.uk/en/resources/features/ha-clustering) | VIP Failover、Active-Active／Active-Passive、State Synchronization |
| [HAProxy Documentation](https://docs.haproxy.org/) | Proxy Failover |
| [NGINX HTTP Upstream Module](https://nginx.org/en/docs/http/ngx_http_upstream_module.html) | Backup Backend |
| [gRPC — Custom Load Balancing](https://grpc.io/docs/guides/custom-load-balancing/) | Client-side Load Balancing |
| [Istio — Traffic Management](https://istio.io/latest/docs/concepts/traffic-management/) | Service Mesh |
| [Istio — Locality Failover](https://istio.io/latest/docs/tasks/traffic-management/locality-load-balancing/failover/) | Locality-based Failover |
| [Cilium — Cluster Mesh](https://docs.cilium.io/en/stable/network/clustermesh/) | Multi-Cluster Networking |
| [Cilium — Service Affinity](https://docs.cilium.io/en/stable/network/clustermesh/affinity/) | Cross-cluster Failover |

### 11.3 Stateful and Asynchronous Workloads

| Reference | Related Topics |
| --- | --- |
| [Patroni Documentation](https://patroni.readthedocs.io/en/latest/) | PostgreSQL HA |
| [Redis Sentinel](https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/) | Primary Failover |
| [Longhorn](https://longhorn.io/docs/) | Distributed Block Storage |
| [Rook](https://rook.io/docs/rook/latest-release/Getting-Started/intro/) | Cloud-native Storage |
| [CRIU](https://www.criu.org/Main_Page) | Process Checkpoint/Restore |
| [RabbitMQ — Consumer Acknowledgements](https://www.rabbitmq.com/docs/confirms) | Message Redelivery |
| [RabbitMQ — Quorum Queues](https://www.rabbitmq.com/docs/quorum-queues) | Broker Replication |
| [Apache Kafka Documentation](https://kafka.apache.org/documentation/) | Consumer Group、Partition Replication |

### 11.4 Industry Architecture and Engineering Blogs

| Reference | Related Topics |
| --- | --- |
| [Static stability using Availability Zones](https://aws.amazon.com/builders-library/static-stability-using-availability-zones/) | Static Stability、Spare Capacity |
| [Designing for high availability and resiliency in Amazon EKS applications](https://docs.aws.amazon.com/prescriptive-guidance/latest/ha-resiliency-amazon-eks-apps/introduction.html) | Kubernetes HA Architecture |
| [Amazon EKS — Zonal Shift](https://docs.aws.amazon.com/eks/latest/userguide/zone-shift.html) | Zonal Fault Isolation |
| [Disaster Recovery Options in the Cloud](https://docs.aws.amazon.com/whitepapers/latest/disaster-recovery-workloads-on-aws/disaster-recovery-options-in-the-cloud.html) | Warm Standby、Pilot Light |
| [Timeouts, retries, and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) | Retry Storm Prevention |
| [Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/) | Overload Protection |
| [Google SRE — Handling Overload](https://sre.google/sre-book/handling-overload/) | Overload Management |
| [Google SRE — Addressing Cascading Failures](https://sre.google/sre-book/addressing-cascading-failures/) | Cascading Failure |
| [Google SRE — Managing Critical State](https://sre.google/sre-book/managing-critical-state/) | Distributed Consensus |
| [Chaos Mesh](https://chaos-mesh.org/docs/) | Failure Injection |
| [Mirantis — High availability in Kubernetes](https://docs.mirantis.com/mcp/q4-18/mcp-ref-arch/kubernetes-cluster-plan/kubernetes-ha.html) | HAProxy、Keepalived、Control Plane 元件角色（MCP Q4'18 歷史架構） |
| [Salwan Mohamed — Building a Production-Grade, High-Availability Kubernetes Cluster with kubeadm: A Platform Engineer's Guide](https://medium.com/@salwan.mohamed/building-a-production-grade-high-availability-kubernetes-cluster-with-kubeadm-a-platform-3951dea0fa9a) | kubeadm、External etcd、HAProxy／Keepalived 部署案例（2025） |

### 11.5 Academic Papers

- H. Gu, A. J. Mashtizadeh and B. Wong, "HA/TCP: A Reliable and Scalable Framework for TCP Network Functions," in Proceedings of the 22nd USENIX Symposium on Networked Systems Design and Implementation (NSDI 25), pp. 899-914, 2025. [USENIX](https://www.usenix.org/conference/nsdi25/presentation/gu).
- H. Schmidt, Z. Rejiba, R. Eidenbenz and K.-T. Förster, "Transparent Fault Tolerance for Stateful Applications in Kubernetes with Checkpoint/Restore," in 2023 42nd International Symposium on Reliable Distributed Systems (SRDS), pp. 129-139, 2023, doi: [10.1109/SRDS60354.2023.00022](https://doi.org/10.1109/SRDS60354.2023.00022).
- B. Ramasamy, Y. Na, W. Kim, K. Chea and J. Kim, "HACM: High Availability Control Method in Container-Based Microservice Applications Over Multiple Clusters," in IEEE Access, vol. 11, pp. 3461-3471, 2023, doi: [10.1109/ACCESS.2022.3233159](https://doi.org/10.1109/ACCESS.2022.3233159).
- A. C. Snoeren, D. G. Andersen and H. Balakrishnan, "Fine-Grained Failover Using Connection Migration," in Proceedings of the 3rd USENIX Symposium on Internet Technologies and Systems (USITS 01), pp. 221-232, 2001. [USENIX](https://usenix.org/legacy/publications/library/proceedings/usits01/full_papers/snoeren/snoeren_html/index.html).
- D. Ongaro and J. Ousterhout, "In Search of an Understandable Consensus Algorithm," in Proceedings of the 2014 USENIX Annual Technical Conference (USENIX ATC 14), pp. 305-319, 2014. [USENIX](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro).

### 11.6 Telecommunications Standards

| Reference | Related Topics |
| --- | --- |
| [3GPP TS 23.501](https://www.3gpp.org/dynareport/23501.htm) | 5G System Architecture、AMF Set、AMF Recovery |
| [3GPP TS 23.502](https://www.3gpp.org/dynareport/23502.htm) | 5G System Procedures |
| [3GPP TS 38.413](https://www.3gpp.org/dynareport/38413.htm) | NGAP、N2 Signaling |
| [3GPP TS 33.501](https://www.3gpp.org/dynareport/33501.htm) | NAS Security Context |
| [RFC 9260 — SCTP](https://www.rfc-editor.org/rfc/rfc9260.html) | SCTP Multihoming |
| [RFC 9000 — QUIC](https://www.rfc-editor.org/rfc/rfc9000.html) | QUIC Connection Migration |
