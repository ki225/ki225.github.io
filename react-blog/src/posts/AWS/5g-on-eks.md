---
title: Running 5G Core on Amazon EKS：Challenges and Architectural Design
date: 2026-10-25 10:01:00
tags: [AWS, Kubernetes, EKS, 5G, free5GC]
---

## 緣起

5G Core 採用 Service-Based Architecture（SBA），由多個網路功能（NF）分工合作，例如 AMF 負責手機（UE）註冊，SMF 負責管理資料連線。這樣的設計和微服務架構很像，所以我們可以把各個 NF 封裝成容器，再用 Kubernetes 部署及管理。

不過，雖然地端和 Amazon EKS 都用 Kubernetes，底層的網路和儲存環境卻不同，原本的部署設定沒辦法直接從地端照搬上雲，所以這篇想分享，把 free5GC 從地端搬到 Amazon EKS 時，需要做哪些調整才能讓 UE 透過 5G Core 上網。

這篇文章會分享

## 1. Kubernetes vs. Amazon EKS

### 什麼是 Kubernetes？

Kubernetes（K8s）是一個開源的容器編排平台，主要用來管理容器化應用程式的部署、資源調度、擴展以及生命週期。

在了解 Kubernetes 如何運作之前，我們先認識幾個基本的概念。

| 元件 | 說明 |
|---|---|
| Container | 將應用程式及其執行所需的相依套件封裝在一起，提供相對獨立的執行環境。 |
| Pod | Kubernetes 中最小的部署單位，可以包含一個或多個 Container，彼此共享網路及指定的儲存資源。 |
| Node | 實際執行 Pod 的機器，可以是實體機或虛擬機（VM）。 |
| Cluster | 由 Control Plane 和一個或多個 Worker Node 組成的 Kubernetes 叢集。 |
| Control Plane | 負責管理整個 Cluster，包含資源調度、狀態管理及 API 請求處理。 |

這些元件之間的關係可以透過下圖來理解。
```mermaid
flowchart LR
    subgraph Cluster["Kubernetes Cluster"]
        CP["Control Plane"]

        subgraph Workers[" "]
            direction LR
            subgraph Node1["Worker Node 1"]
                subgraph Pod1["Pod"]
                    AMF["AMF Container"]
                end
                subgraph Pod2["Pod"]
                    SMF["SMF Container"]
                end
            end

            subgraph Node2["Worker Node 2"]
                subgraph Pod3["Pod"]
                    UPF["UPF Container"]
                end
                subgraph Pod4["Pod"]
                    NRF["NRF Container"]
                end
            end
        end

        CP -.->|管理與調度| Node1
        CP -.->|管理與調度| Node2
    end

    style Workers fill:none,stroke:none
```

以 5G 網路而言，由於 5G 核心網路可以依據不同功能拆分成多個 Network Functions（NFs），像是負責 UE 註冊及移動性管理的 AMF、負責 Session 管理的 SMF 等等，我們就可以把這些 nf 封裝成 Container Image，並部署在不同的 Pod 中，這樣 Kubernetes 會根據各個 Node 的可用資源及我們所設定的排程條件，決定這些 Pod 要在哪一台 Node 上執行。

除此之外，Kubernetes 也提供了許多資源物件，方便我們管理這些服務，像是

| Resource | 用途 | 以 5G 應用為例 |
|---|---|---|
| Deployment | 管理 Pod 的副本數量及更新 | 管理 AMF Pod 的部署與更新 |
| Service | 提供穩定的服務存取端點 | 讓 gNB 可以透過固定的服務名稱找到 AMF |
| ConfigMap | 管理應用程式的設定 | 儲存 `amfcfg.yaml`、`smfcfg.yaml` 等 nf 的設定檔 |


### 那 Amazon EKS 又是什麼？

Amazon Elastic Kubernetes Service（Amazon EKS）是 AWS 提供的 Managed Kubernetes Service，在自行架設 Kubernetes 的情況下，我們需要自行建置及維護 API Server、etcd、Scheduler、Controller Manager 等 Control Plane 元件，而使用 EKS 時，這些元件則由 AWS 負責管理。

> 搬到 EKS 後，雖然我們不用管理 control plane 的元件，不過我們還是可以繼續用 `kubectl` 管理 Pod 和 Service。

| | Self-managed Kubernetes | Amazon EKS（EC2 Managed Node Group） |
|---|---|---|
| Control Plane | 自行建置及管理 | AWS 管理 |
| Worker Node | 實體機或 VM | Amazon EC2 |
| Container Networking | Calico、Flannel 等 | Amazon VPC CNI（預設） |
| Persistent Storage | Local Storage、NFS 等 | Amazon EBS、EFS 等 |
| Node Lifecycle | 自行管理 | EKS Managed Node Group 協助管理 |
| AWS 資源整合 | 額外設定 | 提供相關原生整合機制 |

那麼，實際執行 Pod 的 Worker Node 呢？

EKS 提供了多種運算資源的管理方式，包含 Managed Node Groups、Self-managed Nodes 以及 AWS Fargate 等，在接下來的分享我們會採用 [Managed Node Groups](https://docs.aws.amazon.com/eks/latest/userguide/managed-node-groups.html)，由 Amazon EC2 Instance 擔任 Kubernetes 的 Worker Node，並透過 EKS 協助管理這些 Node 的建立、更新及生命週期。

> Amazon EC2 就把他想像是一台 AWS 提供的電腦主機就好

![標準 EKS 與 EKS Auto Mode 的管理責任比較](images/AWS/5g-on-eks/eks-standard-vs-auto-mode.png)
*圖片來源：[AWS — What is Amazon EKS?](https://docs.aws.amazon.com/eks/latest/userguide/what-is-eks.html)*


## 2. 在 Amazon EKS 部署 5G Core 的技術挑戰

如同前面所提到的，雖然 Amazon EKS 同樣是基於 Kubernetes 的服務，但在底層的運算資源、網路及儲存架構上，仍與地端環境有所差異。因此，原本在地端部署 free5GC 的方式並不一定能直接套用到 EKS 上。

接下來就分享三個在部署過程中需要特別注意的部分

### 2.1 Challenge 1：Container Networking

在 Kubernetes 中，Pod 之間的網路通訊主要透過符合 Container Network Interface（CNI）規範的網路外掛來實現，以我們在地端使用的 MicroK8s 為例，預設採用 Calico 作為 CNI Plugin，而 Amazon EKS 則預設使用 Amazon VPC CNI，這兩者在 Pod IP 的分配及封包路由機制上有所不同。

| | MicroK8s（Calico） | Amazon EKS（VPC CNI） |
|---|---|---|
| Pod IP 來源 | Calico IP Pool | VPC Subnet |
| Pod Networking | 預設使用 VXLAN Overlay Network | 整合 AWS VPC 原生網路 |
| IP Address Management | Calico IPAM | Amazon VPC CNI IPAM |

那麼，這些差異會如何影響 free5GC 的部署呢？

#### 5G Core 的網路介面

在 5G Core 中，不同的 NF 會透過不同的網路介面及協定進行通訊

| Interface | 連接對象 | Protocol |
|---|---|---|
| SBI | Control Plane NFs | HTTP/2 |
| N2 | gNB ↔ AMF | NGAP / SCTP |
| N3 | gNB ↔ UPF | GTP-U / UDP |
| N4 | SMF ↔ UPF | PFCP / UDP |
| N6 | UPF ↔ Data Network | IP |

![5G Core 控制面與使用者面的 N1、N2、N3、N4、N6 介面](images/AWS/5g-on-eks/5g-core-interfaces.png)
*圖片來源：[free-ran-ue — 5G Core Book，第 2.4 節：5G 接口與協定分類](https://free-ran-ue.github.io/doc-5g-core-book/zh/part1-history/chapter2/)*

以 UPF 為例，它需要透過 N3 接收來自 gNB 的資料封包，透過 N4 接收 SMF 下發的封包處理規則，再透過 N6 將 UE 的資料轉送至外部網路。

然而，Kubernetes 預設通常只會為每個 Pod 配置一張主要的網路介面（`eth0`），那這樣的話，我們是不是也需要為 UPF Pod 配置三張網卡才能讓 UPF 同時具有 N3、N4、N6 三個介面呢？

#### Multus vs. Non-Multus

其實 5G Core 中所提到的 N3、N4、N6 都是邏輯上的網路介面，可以根據實際的網路架構及部署需求，決定是否使用獨立的網卡。


**Multus Architecture**

```mermaid
flowchart LR
    K8S["Cluster Network"]
    GNB["gNB"]
    SMF["SMF"]
    DN["Data Network"]

    subgraph UPF["UPF Pod"]
        ETH["eth0<br/>Default Network"]
        N3["net1<br/>192.168.3.1"]
        N4["net2<br/>192.168.4.1"]
        N6["net3<br/>192.168.6.1"]
    end

    K8S <--> ETH
    GNB <-->|"N3 / GTP-U"| N3
    SMF <-->|"N4 / PFCP"| N4
    N6 <-->|"N6 / IP"| DN

    style N3 fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
    style N4 fill:#fef3c7,stroke:#d97706,color:#92400e
    style N6 fill:#dcfce7,stroke:#16a34a,color:#166534
```

假設今天我們希望將 Control Plane 和 User Plane 的流量分別配置在不同的網段，讓不同類型的流量具有各自的路由及存取規則，就可以透過 Multus CNI 為 Pod 建立額外的網路介面。

**Non-Multus Architecture**
```mermaid
flowchart LR
    GNB["gNB Pod"]
    SMF["SMF Pod"]
    DN["Data Network"]

    subgraph UPF["UPF Pod"]
        ETH["eth0<br/>10.0.1.10"]
    end

    GNB <-->|"N3 / GTP-U"| ETH
    SMF <-->|"N4 / PFCP"| ETH
    ETH <-->|"N6 / IP"| DN

    style ETH fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
```

而在 Non-Multus 的架構下，UPF 可以透過同一張 `eth0` 接收來自 gNB 的 GTP-U 封包（UDP 2152）及 SMF 的 PFCP 訊息（UDP 8805），並透過相同的網路介面將 UE 的資料封包轉送至外部網路。

---

不過，在這次分享的實作環境中，free5GC 及模擬的 gNB 都部署在同一個 EKS Cluster 內，透過預設的 Pod Network 即可滿足各個 NF 之間的通訊需求，暫時也沒有將這些流量獨立隔離的需求，因此本文會先採用 Non-Multus 的架構。

> free5gc-helm 目前同時支援 Multus 及 Non-Multus 兩種部署模式，其中 Non-Multus 為預設的部署方式。詳細說明可以參考 [free5GC 官方文件](https://free5gc.org/guide/7-free5gc-helm/)。

#### free5gc-helm 同樣支援 Non-Multus，原本的網路設定可以直接沿用到 aws 嗎？

既然地端及 EKS 都採用 Non-Multus 的架構，而且 UPF 都是透過 `eth0` 收送封包，那原本的設定應該就可以直接沿用了吧？

這時候就要回到前面提到的 CNI 差異。當 UPF 要將 UE 的封包轉送至外部網路時，需要知道該在哪一張網路介面上設定 NAT 規則，而在本文使用的 free5gc-helm UPF 預設設定中，可以看到以下內容

```yaml
dnnList:
  - dnn: internet
    cidr: 10.60.0.0/16
    natIfCIDR: 192.168.0.0/16
    ipForwardEnable: true
    # natifname: eth0
```

上面的配置中有兩個不同用途的 CIDR。
- `cidr`：UE 所使用的 IP Address Pool。
- `natIfCIDR`：UPF 用來尋找 NAT 出口網卡的 IP 網段。

假設我們在地端的 MicroK8s 環境中，Calico 分配給 UPF Pod 的 IP Address 為 `192.168.1.10`，由於該 IP 位於 `192.168.0.0/16` 的範圍內，因此 UPF 可以順利找到 eth0 並設定 NAT 規則。然而，搬到 EKS 後，Pod 的 IP Address 會由 Amazon VPC CNI 從 VPC Subnet 中分配。假設此時 UPF Pod 取得的 IP Address 為 `10.0.1.10`，就會發生以下情況。

| | On-Premises | Amazon EKS |
|---|---|---|
| CNI Plugin | Calico | Amazon VPC CNI |
| Network Interface | `eth0` | `eth0` |
| UPF Pod IP | `192.168.1.10` | `10.0.1.10` |
| `natIfCIDR` | `192.168.0.0/16` | `192.168.0.0/16` |
| 是否符合設定的網段 | ✅ | ❌ |

可以發現，雖然地端及 EKS 中的 UPF 都使用 eth0 作為對外的網路介面，但由於兩者的 Pod IP 所屬網段不同，直接沿用原本的 natIfCIDR 設定，就可能導致 UPF 找不到符合條件的網路介面，進而初始化失敗。那麼，這個問題該怎麼解決呢？

free5GC 的 UPF 提供了兩種指定 NAT 出口網卡的方式。
| Parameter | 說明 |
|---|---|
| `natIfCIDR` | 根據網路介面的 IP Address 是否位於指定網段內，尋找對應的網卡。 |
| `natifname` | 直接透過網路介面的名稱指定網卡。 |

因此我們可以將 `natIfCIDR` 修改成符合 EKS Pod Network 的網段，或是直接透過 `natifname` 指定出口網卡的名稱。

考量到這次採用 Non-Multus 的架構，且 UPF 對外使用的網路介面為 `eth0`，因此接下來我們會採用第二種方式，避免網路設定依賴特定的 Pod IP 網段。至於為什麼 UPF 在轉送 UE 的封包時需要設定 NAT，我們會在 Challenge 3 中進一步說明。

### 2.2 Challenge 2：Linux Kernel Dependency

一般在部署容器化應用程式時，只要準備好 Container Image，我們就可以透過 Kubernetes 將應用程式部署到不同的 Worker Node 上，不過 free5GC 中的 UPF 有一個比較特殊的地方，它的 UPF 需要使用 gtp5g，這是一個 Linux Kernel Module，主要用來處理 GTP-U 封包，以及執行 SMF 透過 PFCP 所下發的封包偵測及轉送規則。

由於 Container 會共用 Host 的 Linux Kernel，因此即使我們已經將 UPF 封裝成 Container Image，底層的 Worker Node 仍然需要安裝相容的 gtp5g Kernel Module。

```mermaid
flowchart TB
    subgraph Node1["Worker Node 1"]
        UPF1["UPF Pod"]
        Kernel1["Linux Kernel"]
        GTP1["gtp5g Module ✓"]
        UPF1 --> Kernel1
        Kernel1 --> GTP1
    end

    subgraph Node2["Worker Node 2"]
        UPF2["UPF Pod"]
        Kernel2["Linux Kernel"]
        GTP2["gtp5g Not Installed ✗"]
        UPF2 --> Kernel2
        Kernel2 -.-> GTP2
    end

    style GTP1 fill:#d4edda,stroke:#28a745,color:#155724
    style GTP2 fill:#f8d7da,stroke:#dc3545,color:#721c24
```

在地端的單機 MicroK8s 環境中，我們只需要在該台主機上安裝 gtp5g 即可。但當我們將 free5GC 搬到具有多個 Worker Node 的 EKS Cluster 時，就需要額外考量以下幾個問題。
- Worker Node 所使用的 Linux Kernel 版本是否與 gtp5g 相容？
- 如何確保 UPF Pod 被排程到已經安裝 gtp5g 的 Worker Node 上？
- 當 Node Group 擴展或替換 EC2 Instance 時，如何確保新的 Worker Node 也具備相同的執行環境？

這些問題也會影響我們後續對 EKS 運算資源、Worker Node 作業系統及 Pod Scheduling 的選擇。

### 2.3 Challenge 3：UE Traffic Forwarding

即使前面提到的 NF 都已經成功部署，UE 也順利完成 Registration 及 PDU Session Establishment，難道這樣就代表 UE 可以正常上網了嗎？在回答這個問題之前，我們先來了解一下，當 UE 透過 5G Core 存取外部網路時，封包是如何傳輸的。

#### UE 到 Data Network 的封包傳輸流程

假設今天我們使用手機瀏覽網頁上網，當 UE 建立好 PDU Session 後，接下來的資料傳輸主要會經過 gNB、UPF，最後到達外部的 Data Network（DN）。

```mermaid
flowchart LR
    UE["UE<br/>10.60.0.1"] <--> GNB["gNB"]
    GNB <-->|"N3 · GTP-U"| UPF["UPF"]
    UPF <-->|"N6 · IP"| DN["Data Network<br/>1.1.1.1"]
```
> 上圖為簡化的 5G User Plane 傳輸流程。

當 Data Network 回傳資料時，UPF 則會將封包重新進行 GTP-U Encapsulation，透過對應的 GTP-U Tunnel 傳送至 gNB，再由 gNB 將資料送回 UE。


#### Pod IP Address vs. UE IP Address

了解封包的傳輸流程後，還有一個容易混淆的地方，就是 UE 的 IP Address 和執行 UE 模擬程式的 Pod IP Address 有什麼不同？

當我們透過 Kubernetes 部署 free-ran-ue 時，CNI Plugin 會在建立 Pod 的過程中為其配置網路介面及 IP Address。然而當模擬的 UE 成功向 5G Core 註冊並建立 PDU Session 後，free5GC 會再從我們所設定的 UE IP Pool 中分配一個 IP Address，free-ran-ue 也會建立對應的 Tunnel Interface。

假設我們的 UE IP Pool 為 `10.60.0.0/16`，此時在同一個 UE Pod 中，就可能看到以下兩個不同用途的網路介面。

| | Pod Network | UE Network |
|---|---|---|
| Network Interface | `eth0` | `ueTun0` |
| IP Address | `10.0.1.210` | `10.60.0.1` |
| IP 分配來源 | CNI Plugin | free5GC |
| 取得時間 | Pod 啟動時 | PDU Session 建立時 |
| 用途 | Kubernetes Pod 網路通訊 | UE 透過 5G Core 傳輸資料 |

這也代表，如果我們直接在 UE Pod 中執行 `ping 1.1.1.1`，封包有可能透過 `eth0` 直接送往外部網路，完全沒有經過我們所部署的 5G Core，因此後續在驗證 UE 的網路連線時，我們會特別指定 `ueTun0` 作為封包的出口介面。

> 延伸閱讀：[free5GC 官方 Helm 部署教學](https://free5gc.org/guide/quick-setup-helm/)

#### 為什麼 UPF 需要 NAT？

回到前面介紹的封包傳輸流程，假設今天 UE 想要存取 `1.1.1.1`，當 UPF 收到來自 gNB 的 GTP-U 封包並完成 Decapsulation 後，取得的原始 IP 封包會是以下內容。

```text
Source IP      : 10.60.0.1
Destination IP : 1.1.1.1
```

這時候就會遇到一個問題。`10.60.0.1` 是由 free5GC 分配給 UE 的 IP Address，如果外部網路沒有配置通往 UE IP Pool 的路由，即使 UPF 成功將封包送出去，回程的封包也不一定能夠找到原本的 UE。

其中一種解決方式，就是透過 Source Network Address Translation（SNAT），將 UE 封包的來源 IP Address 轉換成 UPF 出口網卡的 IP Address。

假設 UPF 的出口網卡 `eth0` 所取得的 IP Address 為 `10.0.1.10`，經過 SNAT 後，封包就會產生以下變化。

| | Before SNAT | After SNAT |
|---|---|---|
| Source IP | `10.60.0.1` | `10.0.1.10` |
| Destination IP | `1.1.1.1` | `1.1.1.1` |

當回應封包回到 UPF 時，就可以根據先前的 NAT 連線紀錄，將目的 IP 還原為 `10.60.0.1`，再透過對應的 GTP-U Tunnel 將封包送回 UE。

這也就是前面 Challenge 1 中，UPF 需要指定 NAT 出口網卡的原因。除此之外，由於 UPF 需要將收到的 IP 封包繼續轉送至其他網路，因此也需要啟用 Linux Kernel 的 IP Forwarding 功能。

> 延伸閱讀：[free5GC 官方文件 — UPF N6 NAT Configuration](https://free5gc.org/guide/10-UPF-Config/)

不過，如果仔細觀察上面的例子，會發現即使經過 UPF 的 SNAT，封包的來源 IP `10.0.1.10` 仍然是一個 Private IP Address。如何讓這些封包存取 Internet，就是接下來在設計 AWS 部署架構時，會進一步分享的部分。


## 3. free5GC 部署架構設計

透過前面幾個 Challenge，我們可以發現，將 free5GC 搬到 EKS 時，除了 Kubernetes 本身的部署設定之外，還需要考量底層的網路環境、Worker Node 的 Linux Kernel，以及 UE 封包對外轉送的方式。

接下來，我們會先從 free5GC 官方提供的 Helm 部署架構開始，了解在地端 Kubernetes 環境中，各個元件是如何運作的，再進一步比較搬到 AWS 後，整體架構需要做哪些調整。

### 3.1 On-Premises Architecture

#### 什麼是 Helm？

在 Kubernetes 中，如果我們想要部署一個 AMF，除了需要透過 Deployment 定義要使用的 Container Image、Pod 的副本數量之外，還需要透過 Service 提供其他 NF 存取 AMF 的端點，以及 ConfigMap 管理 AMF 所需要的設定檔。光是部署一個 AMF，就可能需要維護好幾份 YAML 檔案，更何況 free5GC 還包含了 SMF、UPF、NRF、UDM、AUSF 等不同的 NF。

為了簡化這些 Kubernetes Resources 的部署及管理，free5GC 官方提供了 [free5gc-helm](https://github.com/free5gc/free5gc-helm) 專案，讓我們可以透過 Helm 部署整套 5G Core。

其中 [Helm](https://helm.sh/docs/intro/using_helm/) 是 Kubernetes 的套件管理工具，如果有使用過 Ubuntu 的 `apt` 或 Node.js 的 `npm`，其實可以將 Helm 想像成類似的工具，只是它所管理的是 Kubernetes 上的應用程式。以下是 Helm 的三個基本概念。

| 名詞 | 說明 |
|---|---|
| Chart | 將應用程式所需要的 Kubernetes Resource Templates 及相關設定打包成一個可重複使用的套件。 |
| Values | 用來設定 Chart 中的參數，例如 Container Image、Replica 數量及網路設定等。 |
| Release | 將 Chart 安裝至 Kubernetes Cluster 後所建立的應用程式實例。 |

以 free5gc-helm 為例，如果我們只需要部署單一 UPF，就可以在 Values 中加入以下設定。

```yaml
global:
  userPlaneArchitecture: single
```

Helm 會將我們所提供的 Values 帶入 Chart 中的 Templates，產生對應的 Kubernetes YAML，再透過 Kubernetes API 建立相關資源。

```mermaid
flowchart LR
    A["Helm Chart<br/>Templates"]
    B["values.yaml<br/>部署參數"]
    C["Helm"]
    D["Kubernetes Manifests"]
    E["Kubernetes Cluster"]

    A --> C
    B --> C
    C --> D
    D --> E
```

這樣當我們需要針對不同的部署環境調整設定時，就可以透過修改 Values 的方式來管理大部分的差異。

> 延伸閱讀：[W9 — 5GC Deployment - free5GC Compose & Helm](https://cndi-free5gc.github.io/doc-slide/slides/W9%205GC%20Deployment%20-%20free5GC%20Compose%20%26%20Helm.pdf#page=47)

#### free5GC Helm Chart Architecture

如果打開 free5gc-helm 的 Repository，可以看到它將各個 NF 拆分成不同的 Subchart，再透過一個主要的 Chart 統一管理。

以下為簡化後的目錄結構。

```text
free5gc-helm/
└── charts/
    ├── free5gc/
    │   ├── Chart.yaml
    │   ├── values.yaml
    │   └── charts/
    │       ├── free5gc-amf/
    │       ├── free5gc-smf/
    │       ├── free5gc-upf/
    │       ├── free5gc-nrf/
    │       ├── free5gc-ausf/
    │       ├── free5gc-udm/
    │       ├── free5gc-webui/
    │       ├── mongodb-15.6.0/
    │       └── ...
    └── free-ran-ue/
```

在這篇文章我們主要會使用以下兩個 Chart。

| Chart | 用途 |
|---|---|
| `free5gc` | 部署 5G Core 中的各個 NF、MongoDB 及 WebConsole。 |
| `free-ran-ue` | 模擬 gNB 及 UE，用來驗證 5G Core 的功能。 |

這兩個 Chart 可以分別安裝及管理，因此我們可以先完成 5G Core 的部署，接著透過 WebConsole 建立 Subscriber Information，最後再啟動模擬的 UE 進行測試。

#### 地端部署架構

這次我們會以 [free5GC 官方 Helm 部署文件](https://free5gc.org/guide/7-free5gc-helm/) 所使用的 MicroK8s 環境作為地端架構的參考。MicroK8s 是由 Canonical 提供的輕量化 Kubernetes 發行版，可以在單一台 Linux 主機上建立 Kubernetes Cluster，相當適合用來建置實驗環境。

為了方便後續比較地端及 AWS 的架構差異，兩邊都會採用以下配置。

- Single UPF
- Non-Multus
- free-ran-ue
- MongoDB

整體的地端部署架構如下圖所示。

```mermaid
flowchart TB
    subgraph HOST["地端 Linux 主機 · 單節點 MicroK8s"]
        UE["UE"] <--> GNB["gNB"]
        GNB <-->|"N2"| CP["AMF、SMF 等控制面 NF"]
        GNB <-->|"N3"| UPF["UPF"]
        CP <-->|"N4"| UPF
        CP --- DB["MongoDB"]
        DB --- DISK["主機上的資料目錄"]
        UPF -.-> K["主機 Kernel · gtp5g"]
    end
    UPF <-->|"N6 · 經地端網路出口"| DN["Internet"]
```

在這個架構中，所有的 Pod 都運行在同一台 Linux 主機上，因此我們可以透過以下方式準備 free5GC 所需要的執行環境。

| 元件 | 地端配置 |
|---|---|
| Kubernetes | MicroK8s |
| Container Networking | Calico |
| Compute | Linux Host |
| Kernel Module | 在 Host 上安裝 gtp5g |
| Persistent Storage | Local Persistent Volume |
| Internet Access | 透過地端主機原有的網路出口 |

因為所有 Pod 都部署在同一台主機上，我們只需要在該主機上安裝 gtp5g、設定 IP Forwarding，並確認 UPF Pod 內的網路轉送設定即可。MongoDB 則可以透過 Local Persistent Volume，將 Subscriber Information 等資料儲存在主機上指定的目錄中。

### 3.2 AWS Architecture

在地端，我們只需要一台 Linux 主機就可以把整套 free5GC 跑起來，那如果今天想把這些 NF 分散部署在不同的 EC2 Instance 上，原本的架構又會有哪些變化呢？

接下來我們一樣採用 Single UPF 及 Non-Multus 的架構，將 Kubernetes Control Plane 交給 Amazon EKS 管理，而執行 Pod 的 EC2 Worker Nodes 則會放在 VPC 的 Private Subnet 中，透過 Public Subnet 裡的 NAT Gateway 存取 Internet。

```mermaid
flowchart TB
    subgraph VPC["AWS VPC"]
        subgraph PRIVATE["Private Subnet · EKS Worker Nodes"]
            UE["UE"] <--> GNB["gNB"]
            GNB <-->|"N2"| CP["AMF、SMF 等控制面 NF"]
            GNB <-->|"N3"| UPF["UPF"]
            CP <-->|"N4"| UPF
            CP --- DB["MongoDB"]
            UPF -.-> K["EC2 Kernel · gtp5g"]
        end
        DB --- DISK["Amazon EBS · gp3"]
        subgraph PUBLIC["Public Subnet"]
            NAT["Public NAT Gateway"]
        end
        UPF -->|"N6 · 經 Worker Node 與子網路由"| NAT
        NAT --> IGW["Internet Gateway"]
    end
    IGW --> DN["Internet"]
```

> 為了方便和地端的架構比較，上圖只畫出主要的 NF、MongoDB 及 UE 對外的封包傳輸路徑，實際上我們會在兩個 Availability Zones（AZ）中建立 Subnet。

#### Compute：EC2 Managed Node Groups

前面提到 UPF 需要使用 gtp5g，所以在選擇 EKS 的運算環境時，我們也得考量能不能自行安裝 Kernel Module。好比說，[AWS Fargate](https://docs.aws.amazon.com/eks/latest/userguide/fargate.html) 雖然省去了管理主機的工作，但我們也無法直接管理底層的 Linux Kernel，因此這次會透過 [Managed Node Groups](https://docs.aws.amazon.com/eks/latest/userguide/managed-node-groups.html) 來建立及管理 EC2 Worker Nodes。

那麼，每台 Worker Node 都需要安裝 gtp5g 嗎？其實只要執行 UPF 的 Node 有安裝就可以了，所以這次我們會將 Worker Nodes 分成兩組，再透過 Node Label 搭配 `nodeSelector`，讓 UPF 只會被排程到已經準備好 gtp5g 的 Node 上。

| Node Group | 在這次實驗中的用途 |
|---|---|
| `core-node-group` | 提供一般運算資源，供 AMF、SMF、NRF、MongoDB 及 free-ran-ue 等使用 |
| `upf-node-group` | 需要使用 gtp5g 的 UPF |

這次我們只限制 UPF 的排程位置。其他 Pod 也有可能被排到 `upf-node-group`，等一下可以透過 `kubectl get pods -o wide` 的 `NODE` 欄位觀察實際的分布。

#### Networking：Amazon VPC CNI

在地端我們使用 Calico 管理 Pod Network，而搬到 EKS 後，則會採用預設的 [Amazon VPC CNI](https://docs.aws.amazon.com/eks/latest/userguide/managing-vpc-cni.html)。如果我們想知道 Pod 的 IP 是從哪裡來的，可以從下圖中 EC2 上的 Elastic Network Interface（ENI）來看，這些網卡上的 Private IP 都來自 Worker Node 所在的 Subnet，其中一部分會由 VPC CNI 分配給 Pod。

![Amazon VPC CNI Default Networking](https://d2908q01vomqb2.cloudfront.net/fe2ef495a1152561572949784c16bf23abb28057/2022/08/03/Default-behavior-image-1.jpg)

*圖片來源：[AWS Containers Blog — Amazon VPC CNI Default Networking](https://aws.amazon.com/blogs/containers/leveraging-cni-custom-networking-alongside-security-groups-for-pods-in-amazon-eks/)*

以上圖的 Pod 1 為例，我們可以在 ENI 1 下方找到它所使用的 `10.0.1.210`。假設這個 Pod 執行的是 free-ran-ue 的 UE 模擬程式，那麼 `10.0.1.210` 就是 `eth0` 的 IP，而 Challenge 3 中 `ueTun0` 所使用的 `10.60.0.1`，則是 UE 建立 PDU Session 時由 free5GC 另外分配的。

那如果 gNB 和 UPF 分別被排程到不同的 Worker Node 上，兩者之間又要怎麼通訊呢？以下圖為例，gNB 可以透過 VPC 內的 Pod Network 將 N3 封包送到 UPF，SMF 也可以透過同一個網路下發 N4 的轉送規則，因此我們可以沿用地端的 Non-Multus 架構。

```mermaid
flowchart TB
    subgraph VPC["AWS VPC · 10.0.0.0/16"]
        subgraph PRIVATE["Private Subnet · 10.0.1.0/24"]

            subgraph NODE1["EC2 Worker Node 1"]
                GNB["gNB Pod<br/>10.0.1.20"]
                AMF["AMF Pod<br/>10.0.1.30"]
                SMF["SMF Pod<br/>10.0.1.40"]
            end

            subgraph NODE2["EC2 Worker Node 2"]
                UPF["UPF Pod<br/>eth0: 10.0.1.10"]
            end

            GNB <-->|"N2 / SCTP"| AMF
            GNB <-->|"N3 / GTP-U"| UPF
            SMF <-->|"N4 / PFCP"| UPF
        end
    end

    style UPF fill:#fef3c7,stroke:#d97706,color:#92400e
```

> 上圖以同一個 Private Subnet 內的兩台 Worker Node 為例，省略 Kubernetes Service、DNS 及其他 NF，實際的 Pod IP 會依照排程位置及當時可用的位址而有所不同。

回到 Challenge 1 提到的 NAT 出口網卡，假設 UPF Pod 拿到的是圖中的 `10.0.1.10`，就不符合 Chart 預設的 `192.168.0.0/16`。由於這次地端和 EKS 的 UPF 都是透過 `eth0` 對外通訊，我們可以直接在 free5GC 的設定中指定 `natifname: eth0`，這樣即使換了 Pod 網段，也不需要跟著修改 `natIfCIDR`。

#### Internet Access：NAT Gateway

還記得 Challenge 3 最後提到的問題嗎？當 UE 的封包經過 UPF 的 SNAT 後，來源 IP 雖然已經從 `10.60.0.1` 轉換成 `10.0.1.10`，但它仍然是 VPC 內的 Private IP，那接下來要怎麼連到 Internet 呢？

![私有子網的 EC2 經 Public NAT Gateway 與 Internet Gateway 連外](images/AWS/5g-on-eks/public-nat-gateway.png)

*圖片來源：[AWS 官方文件 — NAT Gateway Use Cases](https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-scenarios.html)。這張示意圖把 NAT Gateway 放在 AZ B，第 4 節的實驗則會放在 AZ A。*

以上圖右下角的 EC2 Instance 為例，當它要存取 Internet 時，封包會依照 Private Subnet 的路由送到 Public Subnet 裡的 [NAT Gateway](https://docs.aws.amazon.com/vpc/latest/userguide/vpc-nat-gateway.html)，再經由 Internet Gateway 對外連線，這樣一來我們就不需要替每台 Worker Node 配置 Public IP。

如果把前面介紹的 5G User Plane 和 AWS 的網路架構放在一起，假設今天 UE 想要存取 `1.1.1.1`，我們就可以沿著封包送出的方向，觀察來源 IP 在哪幾個地方發生變化。

```mermaid
flowchart TB
    UE["UE<br/>Src: 10.60.0.1"]
    GNB["gNB<br/>GTP-U Encapsulation"]
    UPF["UPF SNAT<br/>10.60.0.1 → 10.0.1.10"]
    NODE["Worker Node SNAT<br/>10.0.1.10 → 10.0.1.100"]
    NAT["NAT Gateway<br/>10.0.1.100 → 10.0.2.10"]
    IGW["Internet Gateway<br/>10.0.2.10 → 203.0.113.10"]
    DN["Internet<br/>1.1.1.1"]

    UE --> GNB
    GNB -->|"N3"| UPF
    UPF --> NODE
    NODE --> NAT
    NAT --> IGW
    IGW --> DN

    style UPF fill:#fef3c7,stroke:#d97706,color:#92400e
    style NODE fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
    style NAT fill:#dcfce7,stroke:#16a34a,color:#166534
```

這裡比較容易忽略的是，在 [Amazon VPC CNI 預設的 IPv4 設定](https://docs.aws.amazon.com/eks/latest/userguide/external-snat.html) 下，當 Pod 存取 VPC 以外的位址時，Worker Node 還會先將 Pod IP 轉換成自己的主要 Private IP。因此在上面的例子中，NAT Gateway 收到封包時，看到的來源 IP 會是 `10.0.1.100`，等到封包經過 NAT Gateway 及 Internet Gateway 後，外部主機看到的才會是 NAT Gateway 所關聯的 Elastic IP。

> 圖中的 IP 皆為示意，若我們另外啟用 External SNAT，封包離開 Worker Node 時就會保留 Pod IP，交由後面的 NAT Gateway 處理。

#### Storage：Amazon EBS

除了運算及網路資源之外，還有一個地方需要調整，就是 MongoDB 的資料要放在哪裡。地端的範例使用 Local Persistent Volume，直接把我們透過 WebConsole 建立的 Subscriber Information 存在指定主機的目錄下，但如果 MongoDB Pod 換到另一台 EC2 上，即使目錄名稱相同，也讀不到原本的資料。

搬到 EKS 後，我們會改用 [Amazon EBS](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-volumes.html) 提供的 Block Storage，可以把它想像成一顆能夠掛載到 EC2 Instance 上的虛擬硬碟。以下圖為例，同一台 EC2 除了安裝作業系統的磁碟外，還可以另外掛載 EBS Volume 來存放應用程式的資料。

![EC2 掛載多顆 EBS Volume，與主機上的 Instance Store 對照](images/AWS/5g-on-eks/ec2-ebs-volumes.png)

*圖片來源：[AWS — Root volumes for your Amazon EC2 instances](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/RootDeviceStorage.html)*

這次我們會透過 [Amazon EBS CSI Driver](https://docs.aws.amazon.com/eks/latest/userguide/ebs-csi.html)，讓 Kubernetes 在部署 MongoDB 時依照需求建立一顆 `gp3` 磁碟，並掛載到 Pod 所在的 EC2 上。如此一來，我們就不需要像地端的範例一樣，事先指定要把資料存在哪台主機的哪個目錄下。

## 4. Step by Step：在 Amazon EKS 部署 free5GC

了解整體架構後，接下來我們就從前面提到的 VPC 開始，先把 Worker Nodes 及 Pods 所需要的網路環境建好，再建立 EKS Cluster，最後透過 Helm 部署 free5GC 和 free-ran-ue。

### Prerequisites

這次我們會先透過 AWS CLI 建立 VPC，再用 [eksctl](https://docs.aws.amazon.com/eks/latest/eksctl/what-is-eksctl.html) 建立 EKS Cluster 及 Managed Node Groups，所以在開始之前，記得先在本機安裝以下工具，並確認目前使用的 AWS 身分有權限建立 VPC、EKS、EC2、IAM 及 CloudFormation 相關資源。

- AWS CLI v2
- eksctl（本文使用 `0.234.0`）
- [kubectl](https://docs.aws.amazon.com/eks/latest/userguide/install-kubectl.html)（與叢集最多相差一個次版本，建議與 Step 2 同樣使用 `1.37`）
- Helm（本文使用 `4.2.0`）
- Git
- jq（Step 5 用來讀取 kubelet 的設定）

以下以東京區域（`ap-northeast-1`）為例。先開一個新的 Bash 終端機 A，切換到一個空目錄。稍後我們還會用另一個終端機測試 UE，所以先把兩邊共用的設定存成 `lab.sh`，並替這次實驗指定一份獨立的 kubeconfig。

這裡假設你已經設定好 AWS CLI Profile，請把下面的 `default` 換成自己的 Profile 名稱。如果終端機裡留有其他帳號的 Access Key，可能會蓋過 Profile 的設定，所以我們只在實驗用的終端機清除這些環境變數。

> 如果你是透過環境變數提供臨時憑證，執行前請同時拿掉下面 `unset AWS_ACCESS_KEY_ID ...` 和 `export AWS_PROFILE=default` 這兩行。稍後開啟終端機 B 時，也要先準備好相同帳號的有效憑證。

```bash
umask 077
cat > lab.sh <<'EOF'
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
export AWS_PROFILE=default
export AWS_REGION=ap-northeast-1
export AWS_PAGER=""
LAB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export KUBECONFIG="$LAB_DIR/kubeconfig"
save_lab() { declare -p "$@" >> "$LAB_DIR/ids.sh"; }
if [[ -f "$LAB_DIR/ids.sh" ]]; then source "$LAB_DIR/ids.sh"; fi
EOF
source ./lab.sh

aws --version
aws sts get-caller-identity
eksctl version
kubectl version --client
helm version
git --version
jq --version
```

確認帳號正確後，先查詢有沒有同名的 Cluster 或 CloudFormation Stack。下面兩份清單都應該是空的。若有同名資源或查詢失敗，請先停下來確認，尤其不要對既有的環境執行本文的清理指令。

```bash
LAB_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
save_lab LAB_ACCOUNT
aws eks list-clusters --query "clusters[?@=='free5gc-eks']"
aws cloudformation describe-stacks \
    --query "Stacks[?starts_with(StackName, 'eksctl-free5gc-eks-')].StackName"
```

後續請在同一個終端機依序操作。`save_lab` 會把指定的變數寫進 `ids.sh`，這樣即使關掉終端機，只要回到這個目錄執行 `source ./lab.sh`，就能找回資源 ID。這些檔案只留在本機，請勿上傳。

> EKS、EC2、EBS、NAT Gateway 及公有 IPv4 位址都會產生費用。任何一步失敗時，先確認已建立哪些資源，避免重複建立。即使只做到一半，也記得依照第 6 節清理。

### Step 1. Create a VPC

#### 1.1 Network Planning

前面為了方便說明，我們只畫出了一個 Private Subnet 和一個 Public Subnet，但實際建立 [EKS Cluster](https://docs.aws.amazon.com/eks/latest/userguide/network-reqs.html) 時，至少需要提供兩個位在不同 Availability Zone（AZ）的 Subnet，所以這次我們會選擇兩個 AZ，並在各自的 AZ 裡建立一個 Public Subnet 和一個 Private Subnet。

假設我們沿用第 3.2 節的 `10.0.0.0/16` 作為 VPC 的位址範圍，那麼四個 Subnet 就可以像下表這樣分配。

| Availability Zone | Private Subnet | Public Subnet |
|---|---|---|
| AZ A | `10.0.1.0/24` | `10.0.2.0/24` |
| AZ B | `10.0.3.0/24` | `10.0.4.0/24` |

還記得前面提到的 UE IP Pool 嗎？`10.60.0.0/16` 是 free5GC 用來分配 UE IP 的網段，規劃時要避開 VPC 和 Kubernetes Service 使用的網段，所以我們不會在 VPC 裡另外建立一個給 UE 使用的 Subnet。

```mermaid
flowchart TB
    subgraph VPC["VPC · 10.0.0.0/16"]
        subgraph AZA["AZ A"]
            A["Private Subnet A<br/>10.0.1.0/24"]
            PA["Public Subnet A · 10.0.2.0/24<br/>Public NAT Gateway"]
        end
        subgraph AZB["AZ B"]
            B["Private Subnet B<br/>10.0.3.0/24"]
            PB["Public Subnet B<br/>10.0.4.0/24"]
        end
        A -->|"預設路由"| PA
        B -->|"預設路由"| PA
        PA --> IGW["Internet Gateway"]
        PB --> IGW
    end
    IGW --> NET["Internet"]
    style A fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
    style B fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
    style PA fill:#dcfce7,stroke:#16a34a,color:#166534
    style PB fill:#dcfce7,stroke:#16a34a,color:#166534
```

> 這次只是要驗證 UE 能不能透過 5G Core 上網，所以我們先讓兩個 Private Subnet 共用一個位於 AZ A 的 NAT Gateway。這樣雖然可以少建立一個 NAT Gateway，但 AZ B 的對外流量會跨 AZ，也可能產生額外的傳輸費用。

#### 1.2 Create VPC and Subnets

那麼，表格裡的 AZ A 和 AZ B 分別對應到哪兩個可用區呢？先列出目前 Region 可用的 AZ，對照 [EKS 的 Subnet 要求](https://docs.aws.amazon.com/eks/latest/userguide/network-reqs.html) 裡的 `Disallowed Availability Zone IDs`。比對時看的是 `ZoneId`，真正建立 Subnet 時用的才是 `ZoneName`。

```bash
aws ec2 describe-availability-zones \
    --filters Name=zone-type,Values=availability-zone Name=state,Values=available \
    --query 'sort_by(AvailabilityZones, &ZoneName)[].[ZoneName,ZoneId]' --output table
```

以東京為例，下面選了兩個不同的 AZ。請依照自己的查詢結果替換名稱，避開 EKS 不支援的 AZ。

```bash
AZ_A=ap-northeast-1a
AZ_B=ap-northeast-1c
save_lab AZ_A AZ_B
echo "AZ A = $AZ_A, AZ B = $AZ_B"
```

確認畫面上有兩個不同的 AZ，而且都符合 [EKS 的 Subnet 要求](https://docs.aws.amazon.com/eks/latest/userguide/network-reqs.html) 後，我們就可以建立 VPC。由於後面建立 Subnet、Internet Gateway 和 Route Table 時都會用到 VPC ID，所以這裡會透過 `--query` 取出 ID，再用 Bash 的 `$()` 把結果存到變數裡。

```bash
VPC_ID=$(aws ec2 create-vpc --cidr-block 10.0.0.0/16 \
    --tag-specifications 'ResourceType=vpc,Tags=[{Key=Name,Value=free5gc-vpc}]' \
    --query 'Vpc.VpcId' --output text)
save_lab VPC_ID

aws ec2 wait vpc-available --vpc-ids "$VPC_ID"
aws ec2 modify-vpc-attribute --vpc-id "$VPC_ID" --enable-dns-support
aws ec2 modify-vpc-attribute --vpc-id "$VPC_ID" --enable-dns-hostnames
echo "VPC ID = $VPC_ID"
```

除了建立 VPC 之外，我們也分別啟用了 DNS Resolution 及 DNS Hostnames，因為後續 Worker Node 向 EKS Cluster 註冊時會用到這兩項設定。[AWS CLI](https://docs.aws.amazon.com/cli/latest/reference/ec2/modify-vpc-attribute.html) 一次只能修改其中一項，所以這裡會看到兩次 `modify-vpc-attribute`。

接下來我們要在兩個 AZ 裡各建立一組 Public 和 Private Subnet。由於四次操作只有 AZ、CIDR 和名稱不同，這裡就把 [`create-subnet`](https://docs.aws.amazon.com/cli/latest/reference/ec2/create-subnet.html) 寫成一個 Bash function，方便我們直接對照前面的網段規劃。

```bash
create_free5gc_subnet() {
    aws ec2 create-subnet --vpc-id "$VPC_ID" \
        --availability-zone "$1" --cidr-block "$2" \
        --tag-specifications "ResourceType=subnet,Tags=[{Key=Name,Value=free5gc-$3}]" \
        --query 'Subnet.SubnetId' --output text
}

PRIVATE_A=$(create_free5gc_subnet "$AZ_A" 10.0.1.0/24 private-a)
PUBLIC_A=$(create_free5gc_subnet  "$AZ_A" 10.0.2.0/24 public-a)
PRIVATE_B=$(create_free5gc_subnet "$AZ_B" 10.0.3.0/24 private-b)
PUBLIC_B=$(create_free5gc_subnet  "$AZ_B" 10.0.4.0/24 public-b)
save_lab PRIVATE_A PUBLIC_A PRIVATE_B PUBLIC_B

aws ec2 wait subnet-available --subnet-ids "$PRIVATE_A" "$PUBLIC_A" "$PRIVATE_B" "$PUBLIC_B"
aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC_ID" \
    --query 'sort_by(Subnets, &CidrBlock)[].[AvailabilityZone,CidrBlock,SubnetId]' \
    --output table
```

如果你有注意到上面的指令，可能會發現我們只有在名稱裡寫上 `public` 或 `private`，那 AWS 怎麼知道哪個 Subnet 可以直接連到 Internet Gateway 呢？其實關鍵就在於接下來要設定的 Route Table。

#### 1.3 Configure the Public Subnets

我們先建立一個 Internet Gateway（IGW）並將它連接到剛才的 VPC，接著建立一張給兩個 Public Subnet 共用的 Route Table，讓目的地為 `0.0.0.0/0` 的預設路由指向這個 IGW。

```bash
IGW_ID=$(aws ec2 create-internet-gateway \
    --tag-specifications 'ResourceType=internet-gateway,Tags=[{Key=Name,Value=free5gc-igw}]' \
    --query 'InternetGateway.InternetGatewayId' --output text)
save_lab IGW_ID
aws ec2 attach-internet-gateway --internet-gateway-id "$IGW_ID" --vpc-id "$VPC_ID"

PUBLIC_RT=$(aws ec2 create-route-table --vpc-id "$VPC_ID" \
    --tag-specifications 'ResourceType=route-table,Tags=[{Key=Name,Value=free5gc-public}]' \
    --query 'RouteTable.RouteTableId' --output text)
save_lab PUBLIC_RT
aws ec2 create-route --route-table-id "$PUBLIC_RT" \
    --destination-cidr-block 0.0.0.0/0 --gateway-id "$IGW_ID"

for subnet in "$PUBLIC_A" "$PUBLIC_B"; do
    aws ec2 associate-route-table --route-table-id "$PUBLIC_RT" --subnet-id "$subnet"
done
```

#### 1.4 Create a NAT Gateway

有了通往 Internet Gateway 的路由後，我們就可以在 Public Subnet A 建立 [Public NAT Gateway](https://docs.aws.amazon.com/cli/latest/reference/ec2/create-nat-gateway.html)。還記得第 3.2 節提到，當 UE 透過 UPF 連到外部網站時，網站看到的來源 IP 會是 NAT Gateway 的 Elastic IP 嗎？所以這裡我們先透過 `allocate-address` 申請一個 Elastic IP，再把它關聯到 NAT Gateway。

```bash
EIP_ALLOC=$(aws ec2 allocate-address --domain vpc \
    --tag-specifications 'ResourceType=elastic-ip,Tags=[{Key=Name,Value=free5gc-eip}]' \
    --query 'AllocationId' --output text)
save_lab EIP_ALLOC

NAT_ID=$(aws ec2 create-nat-gateway --subnet-id "$PUBLIC_A" \
    --allocation-id "$EIP_ALLOC" --connectivity-type public \
    --tag-specifications 'ResourceType=natgateway,Tags=[{Key=Name,Value=free5gc-nat}]' \
    --query 'NatGateway.NatGatewayId' --output text)
save_lab NAT_ID

echo "NAT Gateway = $NAT_ID, Elastic IP allocation = $EIP_ALLOC"
aws ec2 wait nat-gateway-available --nat-gateway-ids "$NAT_ID"
aws ec2 describe-nat-gateways --nat-gateway-ids "$NAT_ID" \
    --query 'NatGateways[].[State,SubnetId,NatGatewayAddresses[0].PublicIp,FailureMessage]' \
    --output table
```

建立 NAT Gateway 通常會花一點時間，所以我們透過 [`aws ec2 wait`](https://docs.aws.amazon.com/cli/latest/reference/ec2/wait/nat-gateway-available.html) 等它建立完成。如果等待逾時，可以先用上面最後一個指令查看狀態及錯誤訊息，確認狀態為 `available` 後再繼續，避免重複申請 Elastic IP 或建立 NAT Gateway。

#### 1.5 Configure the Private Subnets

接著我們再為兩個 Private Subnet 建立一張 Route Table，做法和前面差不多，只是這次預設路由要透過 `--nat-gateway-id` 指向剛才建立的 NAT Gateway，讓之後部署在這兩個 Subnet 的 Worker Nodes 都能從這裡連到 Internet。

```bash
PRIVATE_RT=$(aws ec2 create-route-table --vpc-id "$VPC_ID" \
    --tag-specifications 'ResourceType=route-table,Tags=[{Key=Name,Value=free5gc-private}]' \
    --query 'RouteTable.RouteTableId' --output text)
save_lab PRIVATE_RT
aws ec2 create-route --route-table-id "$PRIVATE_RT" \
    --destination-cidr-block 0.0.0.0/0 --nat-gateway-id "$NAT_ID"

for subnet in "$PRIVATE_A" "$PRIVATE_B"; do
    aws ec2 associate-route-table --route-table-id "$PRIVATE_RT" --subnet-id "$subnet"
done
```

#### 1.6 Verify Route Tables

最後，我們可以透過 `describe-route-tables` 查看這兩張 Route Table 各自關聯了哪些 Subnet，以及對外的封包會被送到哪個 Gateway。比對時可以搭配前面 `describe-subnets` 列出的 Subnet ID，確認四個 Subnet 都有關聯到正確的 Route Table。

```bash
aws ec2 describe-route-tables --route-table-ids "$PUBLIC_RT" "$PRIVATE_RT" \
    --query 'RouteTables[].{Table:RouteTableId,Subnets:Associations[].SubnetId,Routes:Routes[].{Destination:DestinationCidrBlock,Gateway:GatewayId,Nat:NatGatewayId,State:State}}' \
    --output json
```

| Subnet | Destination | Target |
|---|---|---|
| Private A、B | `10.0.0.0/16` | `local` |
| Private A、B | `0.0.0.0/0` | 同一個 NAT Gateway（`nat-…`） |
| Public A、B | `10.0.0.0/16` | `local` |
| Public A、B | `0.0.0.0/0` | Internet Gateway（`igw-…`） |

好比說，當 UPF 所在的 EC2 要從 GitHub 下載 gtp5g 時，封包會先依照 Private Subnet 的預設路由送到 NAT Gateway，再經由 Public Subnet 的路由送往 Internet Gateway。所以除了確認兩條預設路由都是 `active` 之外，也要確認兩個 Private Subnet 都有關聯到 `$PRIVATE_RT`，否則就可能出現只有其中一個 AZ 的 Node 能連外的情況。

### Step 2. Create an EKS Cluster

有了 VPC 之後，接下來我們就可以透過 eksctl 建立 EKS Cluster。這裡有一個地方要特別注意，如果直接執行 `eksctl create cluster`，eksctl 預設會幫我們建立新的 VPC，所以這次要在設定檔裡指定 [Step 1 建好的 VPC 及 Subnets](https://docs.aws.amazon.com/eks/latest/eksctl/vpc-configuration.html)。

接下來我們在同一個終端機執行以下指令，Bash 就會把剛才存下來的 Region、VPC ID、AZ 名稱和四個 Subnet ID 帶入 `cluster.yaml`。這個指令會覆寫同名檔案，所以執行前記得先確認目前所在的目錄。

```bash
cat > cluster.yaml <<EOF
apiVersion: eksctl.io/v1alpha5
kind: ClusterConfig
metadata:
  name: free5gc-eks
  region: "$AWS_REGION"
  version: "1.37"

autoModeConfig:
  enabled: false

vpc:
  id: "$VPC_ID"
  clusterEndpoints:
    publicAccess: true
    privateAccess: true
  subnets:
    private:
      "$AZ_A":
        id: "$PRIVATE_A"
      "$AZ_B":
        id: "$PRIVATE_B"
    public:
      "$AZ_A":
        id: "$PUBLIC_A"
      "$AZ_B":
        id: "$PUBLIC_B"
EOF
cat cluster.yaml
```

這次我們會自行建立兩組 Managed Node Groups，所以明確關閉 EKS Auto Mode。由於我們會從本機操作 kubectl，範例保留了 Kubernetes API 的 Public Endpoint，同時也啟用 Private Endpoint，讓 VPC 裡的 Worker Nodes 可以透過私有網路連到 API Server。若本機有固定的公網出口 IP，建議依照 [EKS Endpoint 設定說明](https://docs.aws.amazon.com/eks/latest/userguide/cluster-endpoint.html) 限制可以存取 Public Endpoint 的來源範圍。

先確認這個 Region 有提供 Step 3 要用的 Ubuntu 24.04 EKS 映像。下面查的是 Canonical 發布的 amd64 映像。若回傳 `None`，請先停在這裡，確認 Kubernetes 版本、架構和 Region，避免建好 Cluster 卻找不到適合的 Node 映像。

```bash
aws ec2 describe-images --owners 099720109477 \
    --filters 'Name=name,Values=ubuntu-eks/k8s_1.37/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*' \
    --query 'sort_by(Images,&CreationDate)[-1].Name' --output text
```

由於下一步我們要分別設定兩組 Worker Nodes，所以先加上 `--without-nodegroup`，讓 eksctl 先建立 Cluster。這裡也先關閉 eksctl 寫入 kubeconfig 的功能，稍後統一由 AWS CLI 寫到實驗目錄。

```bash
eksctl create cluster -f cluster.yaml --without-nodegroup --write-kubeconfig=false
```

即使在 AWS Console 已經看到 Cluster 進入 `ACTIVE`，eksctl 也可能還在安裝 Add-on。先讓指令執行完畢，不需要重新建立 Cluster。成功後再查詢下面幾個項目。

```bash
aws eks describe-cluster --name free5gc-eks \
    --query 'cluster.[status,resourcesVpcConfig.vpcId,kubernetesNetworkConfig.serviceIpv4Cidr]' \
    --output table

aws eks update-kubeconfig --region "$AWS_REGION" --name free5gc-eks \
    --kubeconfig "$KUBECONFIG"
kubectl config current-context
kubectl get namespaces
```

如果 Cluster 狀態為 `ACTIVE`，VPC ID 也和 Step 1 相同，就可以再核對一下 Service CIDR 有沒有和 UE IP Pool 重疊。這時候雖然 kubectl 已經能列出 Namespace，但我們還沒建立 Worker Node，所以 `kubectl get nodes` 看不到任何 Node、CoreDNS Pod 因為沒有 Node 可以排程而停在 `Pending`，都是正常的。

### Step 3. Create Managed Node Groups

接著我們回到同一份 `cluster.yaml`，在檔案最下方加上以下內容。這裡的 `managedNodeGroups` 要和 `metadata`、`vpc` 對齊，兩組 Node 都設定 [`privateNetworking: true`](https://docs.aws.amazon.com/eks/latest/eksctl/vpc-subnet-settings.html)，讓 eksctl 從前面指定的 Private Subnets 中選擇部署位置。

```yaml
managedNodeGroups:
  - name: core-node-group
    instanceType: m5.xlarge
    desiredCapacity: 1
    privateNetworking: true

  - name: upf-node-group
    instanceType: m5.large
    desiredCapacity: 1
    privateNetworking: true
    amiFamily: Ubuntu2404
    iam:
      attachPolicyARNs:
        - arn:aws:iam::aws:policy/AmazonEKSWorkerNodePolicy
        - arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryPullOnly
        - arn:aws:iam::aws:policy/AmazonEKS_CNI_Policy
        - arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
```

這次我們先讓每組各跑一台 EC2，Instance Type 則可以依照實際的資源需求及 Region 的供應情況調整。由於下一步會使用 `apt` 安裝編譯 gtp5g 所需要的套件，所以 UPF 這組特別指定了 [Ubuntu 24.04 的 EKS 映像](https://docs.aws.amazon.com/eks/latest/eksctl/custom-ami-support.html)，建立前記得確認該 Region 有提供對應 EKS 版本的映像，而且映像所使用的 Linux Kernel 也有相容的 gtp5g 版本。

另外，既然 Worker Nodes 都在 Private Subnet 裡，等一下我們要怎麼登入 EC2 安裝 gtp5g 呢？這裡會透過 AWS Systems Manager 的 Session Manager 連線，所以在 UPF 的 Node Role 加上 `AmazonSSMManagedInstanceCore`。由於我們在 eksctl 裡自行指定了 [`attachPolicyARNs`](https://docs.aws.amazon.com/eks/latest/eksctl/iam-policies.html)，也要一併列出這個範例中 Node 原本需要的權限。

儲存設定檔後，執行 [`eksctl create nodegroup`](https://docs.aws.amazon.com/eks/latest/eksctl/general-nodegroups.html) 建立這兩組 Node，再透過 kubectl 確認各自的狀態及所在的 AZ。

```bash
eksctl create nodegroup -f cluster.yaml
eksctl get nodegroup --cluster free5gc-eks --region "$AWS_REGION"
kubectl get nodes -o wide -L eks.amazonaws.com/nodegroup,topology.kubernetes.io/zone
```

等兩台 Node 都進入 `Ready` 後，再確認 CoreDNS 已經可以運作。接著透過 EKS 自動加上的 Node Group 標籤，找出 `upf-node-group` 對應的 Node 名稱及 EC2 Instance ID。

```bash
kubectl -n kube-system rollout status deployment/coredns --timeout=5m
kubectl get nodes -l eks.amazonaws.com/nodegroup=upf-node-group \
    -o custom-columns=NAME:.metadata.name,PROVIDER:.spec.providerID
UPF_NODE=$(kubectl get nodes -l eks.amazonaws.com/nodegroup=upf-node-group \
    -o jsonpath='{.items[0].metadata.name}')
save_lab UPF_NODE
```

在 `PROVIDER` 欄位的最後會看到一段以 `i-` 開頭的 Instance ID，接著到 **EC2 → Instances** 選擇這台機器，點選 **Connect → Session Manager → Connect**。如果還無法連線，可以先依照 [Session Manager 的前置條件](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-prerequisites.html)，確認 SSM Agent 已啟動、操作帳號和 Node Role 的權限，以及該 Subnet 能否透過 HTTPS 連到 Systems Manager。

> 兩組 Node Group 讓我們可以分開管理執行環境，實際限制 UPF 排程位置的則是後面要設定的 `workload=upf` 標籤和 `nodeSelector`。如果希望其他 Pod 也不能排到 UPF Node 上，還要另外搭配 Taint 和 Toleration。

### Step 4. Install gtp5g

接下來我們會在剛才連線的 UPF Worker Node 上編譯 gtp5g，所以先在 Session Manager 的終端機裡確認 Linux Kernel 版本，並切換到可以寫入的家目錄。

```bash
cd ~
uname -r
```

以下以 Ubuntu Worker Node 為例，安裝編譯 gtp5g 所需要的套件。

```bash
sudo apt update

sudo apt install -y \
    git gcc g++ make cmake \
    autoconf libtool pkg-config \
    libmnl-dev libyaml-dev \
    linux-headers-$(uname -r)
```

這次 Ubuntu 24.04 的 Worker Node 使用 `7.0.0-1021-aws`。一開始我用 `v0.10.3` 的標籤下載原始碼，結果編譯到 `src/gtpu/encap.c` 時，出現 `setup_udp_tunnel_sock` 第二個參數型別不相容的錯誤。後來改用包含[上游修正 #187](https://github.com/free5gc/gtp5g/pull/187) 的版本，才順利編譯及載入。

這裡用完整的 Git Commit 固定原始碼版本。若你先前已下載過 gtp5g，請從 `cd gtp5g` 開始，先確認工作目錄沒有自己修改過的檔案。

```bash
git clone https://github.com/free5gc/gtp5g.git
cd gtp5g
git checkout a4c2bc4a9910e6e8db6d157fa9f3ea8f847df605
git rev-parse HEAD
```

確認輸出和上面的 Commit 一致後，再編譯安裝。

```bash
make clean && make && sudo make install
```

安裝完成後，我們可以透過 `lsmod` 確認 gtp5g 是否已經載入，等一下 Step 5 還會用到這台主機，所以先保留 Session Manager 的連線。

```bash
lsmod | grep gtp5g
modinfo gtp5g | grep '^version'
```

這個 Commit 已經包含編譯修正，但 `modinfo` 顯示的版本仍然是 `0.10.3`。這個版號也會影響 UPF 能不能啟動。這次實驗中，Chart 預設的 `free5gc/upf:v4.3.0` 要求 `0.9.3 <= version < 0.10.3`，所以即使模組載入成功，UPF 仍然會退出。Step 7 我們會改用實際跑通的 `free5gc/upf:v4.3.1`。如果換了 AMI 或 Kernel，記得重新確認模組能否編譯及載入。

如果之後 Worker Node 因為故障而被替換，新建立的 EC2 Instance 並不會自動具有我們手動安裝的 gtp5g。因此若是正式環境，可以考慮將這個步驟整合進 Custom AMI 或 Node Bootstrap 的流程中。

回到本機的終端機 A。我們只有一台 UPF Worker Node，Step 3 已經把它的名稱存到 `UPF_NODE`，現在就替它加上標籤。若有多台 UPF Node，請逐台確認已載入 gtp5g 後再標記。

```bash
kubectl label node "$UPF_NODE" workload=upf --overwrite
kubectl get nodes -l workload=upf
```

### Step 5. Configure Networking and IP Forwarding

由於 UPF 需要將 UE 的封包轉送至 Data Network，因此需要確認 IP Forwarding 的相關設定。

回到 Session Manager 的終端機，在 UPF Worker Node 上確認 IPv4 轉送已啟用，預期會看到 `net.ipv4.ip_forward = 1`。

```bash
sysctl net.ipv4.ip_forward
```

主機上已經是 `1` 了，為什麼還要設定一次呢？UPF Pod 有自己的 Network Namespace。Step 7 的 Chart 會要求在這個 Namespace 裡設定 `net.ipv4.ip_forward=1`，但 Kubernetes 將它列為 [Unsafe Sysctl](https://kubernetes.io/docs/tasks/administer-cluster/sysctl-cluster/)，如果 Node 上的 kubelet 沒有允許這個設定，Pod 就可能會被拒絕，出現 `SysctlForbidden`。

先在 UPF Worker Node 的 Session Manager 終端機找出 kubelet 使用的設定檔和服務名稱。

```bash
ps -C kubelet -o args= | tr ' ' '\n' | grep -E '^--(config|config-dir|allowed-unsafe-sysctls)='
systemctl list-units --type=service '*kubelet*' --no-pager
```

這次 Ubuntu 映像使用 `--config=/etc/kubernetes/kubelet/kubelet-config.json` 和 `snap.kubelet-eks.daemon.service`。若檔案或服務名稱不同，或另有 `--config-dir`、`--allowed-unsafe-sysctls`，先查明生效的設定來源，請勿直接套用下面的指令。

這裡只在實驗用的 UPF Node 放行這一個參數。先備份原本的 JSON 設定檔，保留既有項目，再重新啟動 kubelet。

```bash
(
    set -eu
    cfg=/etc/kubernetes/kubelet/kubelet-config.json
    svc=snap.kubelet-eks.daemon.service
    backup=/var/backups/kubelet-config.before-free5gc.json
    sudo systemctl is-active "$svc"
    sudo test ! -e "$backup"
    sudo cp -p "$cfg" "$backup"
    sudo python3 -I - "$cfg" <<'PY'
import json, sys
from pathlib import Path
path = Path(sys.argv[1])
config = json.loads(path.read_text())
allowed = config.setdefault('allowedUnsafeSysctls', [])
if 'net.ipv4.ip_forward' not in allowed:
    allowed.append('net.ipv4.ip_forward')
path.write_text(json.dumps(config, indent=2) + '\n')
PY
    if ! sudo python3 -I -m json.tool "$cfg" >/dev/null ||
       ! sudo systemctl restart "$svc" ||
       ! (sleep 8 && sudo systemctl is-active "$svc"); then
        sudo cp -p "$backup" "$cfg"
        sudo systemctl restart "$svc"
        echo "已還原設定，請查看 sudo journalctl -u $svc -n 50"
        exit 1
    fi
)
```

回到本機的終端機 A，透過 `/configz` 查看 kubelet **實際使用**的設定，確認清單包含 `net.ipv4.ip_forward`，Node 也已經回到 `Ready`。若使用 Windows 的 Git Bash，下面的 `MSYS_NO_PATHCONV=1` 可以避免 API 路徑被轉換成 Windows 檔案路徑。

```bash
kubectl wait --for=condition=Ready "node/$UPF_NODE" --timeout=5m
MSYS_NO_PATHCONV=1 kubectl get --raw "/api/v1/nodes/$UPF_NODE/proxy/configz" |
    jq '.kubeletconfig.allowedUnsafeSysctls'
```

這個結果代表 kubelet 允許 Pod 提出設定要求。實際轉送有沒有開啟，要等 Step 8 部署之後再進到 UPF Pod 裡確認。如果 EC2 被替換，新 Node 必須重新做 Step 4 和 Step 5。重新開機後，也記得再檢查 `lsmod` 和 `/configz`。

接著我們可以對照第 3.2 節的 Pod Network 架構圖，逐一確認下面幾條路徑，尤其是 gNB、SMF 和 UPF 位於不同的 Node 時，還要留意跨 Node 的流量能不能通過。

- Worker Nodes 之間的 Security Group 規則。
- N2 使用的 SCTP 38412 連線，以及 gNB、AMF 所在 Node 的 SCTP 支援。
- N3 使用的 UDP 2152。
- N4 使用的 UDP 8805。
- UPF 的封包轉送、NAT 與回程路由。
- Private Subnet 存取外部 Data Network 所需要的路由。

另外，UE 所使用的 IP Address Pool 也需要避免和 VPC CIDR、Pod IP Range 及 Kubernetes Service CIDR 發生重疊。

### Step 6. Configure EBS for MongoDB

我們要讓 MongoDB 在安裝時申請一顆 8 GiB 的磁碟。Kubernetes 用 PersistentVolumeClaim（PVC）表示這份申請，並用 PersistentVolume（PV）代表實際提供給 Pod 的儲存空間。StorageClass 則定義要用哪個驅動程式、建立哪種磁碟。

這一步先準備 EBS CSI Driver 和 `gp3` StorageClass。等 Step 8 用 Helm 安裝 MongoDB 時，Chart 會依照 Step 7 的設定提出 PVC，再由 EBS CSI Driver 向 AWS 建立磁碟並協助掛載。

接下來回到本機的終端機 A。[EBS CSI Driver](https://docs.aws.amazon.com/eks/latest/userguide/ebs-csi.html) 的 Controller 需要呼叫 AWS API 建立磁碟。我們透過 [EKS Pod Identity](https://docs.aws.amazon.com/eks/latest/eksctl/pod-identity-associations.html)，把需要的 IAM 權限交給它使用的 Service Account。先看看叢集已經裝了哪些 Add-on。

```bash
aws eks list-addons --cluster-name free5gc-eks
```

如果清單裡還沒有 `eks-pod-identity-agent`，先安裝它。

```bash
eksctl create addon --cluster free5gc-eks --region "$AWS_REGION" \
    --name eks-pod-identity-agent --wait
```

不論 Agent 是原本就有，還是剛安裝的，都先等 EKS 確認它已經進入 `ACTIVE`。

```bash
aws eks wait addon-active --cluster-name free5gc-eks --addon-name eks-pod-identity-agent
```

指令成功結束後，再安裝 `aws-ebs-csi-driver`，讓 eksctl 依照 EKS 建議的權限建立 IAM Role，並將它和 Controller 的 Service Account 關聯起來。若剛才的清單裡已有這個 Driver，只要跳過下面這段安裝指令。

```bash
eksctl create addon --cluster free5gc-eks --region "$AWS_REGION" \
    --name aws-ebs-csi-driver --auto-apply-pod-identity-associations --wait
```

這次實驗中，eksctl 結束時 Driver 還在 `CREATING`，立刻查詢 Deployment 會看到 `NotFound`。所以這裡同樣要先等 EKS 確認 Add-on 已經就緒。

```bash
aws eks wait addon-active --cluster-name free5gc-eks --addon-name aws-ebs-csi-driver
```

> 上面任一個 `wait` 失敗或逾時，就先停下來。執行 `aws eks describe-addon --cluster-name free5gc-eks --addon-name aws-ebs-csi-driver --query 'addon.[status,health.issues]'` 查看原因。如果是 Agent 那一步失敗，把名稱換成 `eks-pod-identity-agent`。確認狀態前，先不要重新安裝。

兩個 Add-on 都進入 `ACTIVE` 後，再查看 IAM 關聯和 Kubernetes 工作負載。

```bash
eksctl get podidentityassociation --cluster free5gc-eks --region "$AWS_REGION"
kubectl -n kube-system rollout status daemonset/eks-pod-identity-agent --timeout=5m
kubectl -n kube-system rollout status deployment/ebs-csi-controller --timeout=5m
kubectl -n kube-system rollout status daemonset/ebs-csi-node --timeout=5m
```

確認 `kube-system` 裡的 `ebs-csi-controller-sa` 有對應的 IAM Role，而且上述三個工作負載都已就緒。如果 Driver 已經存在卻查不到對應的 Role，請先依照 [更新 Add-on 的 Pod Identity 設定](https://docs.aws.amazon.com/eks/latest/eksctl/pod-identity-associations.html) 建立關聯，重新查詢確認後再繼續。實際能不能建立磁碟，要等到 Step 8 有 Pod 申請儲存空間才能驗證。

接著把以下內容存成 `storageclass.yaml`。這裡使用標準 EKS 的 `ebs.csi.aws.com`，EKS Auto Mode 的 provisioner 不同。

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: gp3
provisioner: ebs.csi.aws.com
parameters:
  type: gp3
  encrypted: "true"
volumeBindingMode: WaitForFirstConsumer
reclaimPolicy: Delete
```

```bash
kubectl apply -f storageclass.yaml
```

本例的 EBS 磁碟和掛載它的 EC2 必須位在同一個可用區域（Availability Zone，AZ）。[`WaitForFirstConsumer`](https://kubernetes.io/docs/concepts/storage/storage-classes/#volume-binding-mode) 會等到 MongoDB Pod 要排程時，再依排程條件選擇建立磁碟的 AZ。

這是一次性的實驗，所以選用 `Delete`。**刪除 PVC 後，對應的 EBS 磁碟及 Subscriber 資料也會一併刪除**。如果需要保留資料，請先做好備份。

### Step 7. Configure free5GC Helm Chart

回到裝有 Helm 和 kubectl 的操作端。為了讓下面的 Values 和 Service 名稱對得上，這裡固定使用 [free5gc-helm 的 `8a6d61d` 版本](https://github.com/free5gc/free5gc-helm/tree/8a6d61dbc5591c3b4ff2352dc74c141d543ae96e)。`charts/free-ran-ue` 是 Git submodule，所以切換版本後要一併下載。這樣會固定 Chart 版本，部分容器映像仍使用 `latest` 標籤，實際執行的版本可能隨時間改變。

```bash
git clone https://github.com/free5gc/free5gc-helm.git
cd free5gc-helm
git checkout 8a6d61dbc5591c3b4ff2352dc74c141d543ae96e
git submodule update --init --recursive
```

在 `free5gc-helm` 目錄建立 `values-eks.yaml`。以下假設 UPF Pod 預設對外的介面為 `eth0`，UE 位址池使用 `10.60.0.0/16`。

```yaml
global:
  userPlaneArchitecture: single
  uesubnet: 10.60.0.0/16
  amf:
    multus:
      enabled: false
  smf:
    multus:
      enabled: false
  upf:
    multus:
      enabled: false

free5gc-upf:
  upf:
    image:
      tag: v4.3.1
    nodeSelector:
      workload: upf
    configuration:
      dnnList:
        - dnn: internet
          cidr: 10.60.0.0/16
          natifname: eth0
          ipForwardEnable: true

mongodb:
  extraDeploy: []
  persistence:
    enabled: true
    storageClass: gp3
    size: 8Gi
```

除了 Step 4 提過的 UPF 映像版本外，這份設定還有四個地方要和前面的架構對照。

- **網路介面**　`single` 只部署一個 UPF。AMF、SMF、UPF 都關閉 Multus，使用 VPC CNI 提供的 Pod 網路。
- **排程**　`nodeSelector` 只允許 UPF 落在標有 `workload=upf` 的 Node。若沒有符合條件的 Node，Pod 會停在 `Pending`。
- **UE 封包轉送**　這版 [UPF 的預設設定](https://github.com/free5gc/free5gc-helm/blob/8a6d61dbc5591c3b4ff2352dc74c141d543ae96e/charts/free5gc/charts/free5gc-upf/values.yaml) 會在 `192.168.0.0/16` 尋找 NAT 出口，EKS 的 Pod IP 可能落在其他網段。因此這裡直接指定 `natifname: eth0`。如果更換 UE 位址池，也要核對 SMF 分配的網段與 UPF 的 `cidr`。
- **儲存**　`extraDeploy: []` 移除 Chart 預設要建立的地端 Local PV。MongoDB 會透過 PVC 向 Step 6 的 `gp3` StorageClass 申請 8 GiB 的磁碟。

安裝前，先在本機展開 Chart。這份 YAML 很長，而且很多 Pod 都有 `nodeSelector`，所以我們把符合條件的欄位和來源 Template 一起印出來。

```bash
helm template free5gc-helm ./charts/free5gc \
    -n free5gc -f values-eks.yaml > rendered.yaml
grep -n 'free5gc/upf:' rendered.yaml
awk '/^# Source:/ {src=$0}
     /workload: upf|net.ipv4.ip_forward|natifname: eth0|storageClassName: "?gp3"?|storage: "?8Gi"?/ {
         print src, NR, $0
     }' rendered.yaml
```

先看 `grep` 的結果，確認映像已經換成 `free5gc/upf:v4.3.1`。接著 `awk` 應該會印出五行。`free5gc-upf` 的設定包含 `workload: upf`、`net.ipv4.ip_forward` 及 `natifname: eth0`，MongoDB 的 `volumeClaimTemplates` 則要看到 `gp3` 和 `8Gi`。少了任何一項，請回頭檢查 Values 的縮排和 Chart 版本。到這裡我們只確認了 Helm 產生的設定，下一步再看 Pod 能不能如預期運作。

### Step 8. Deploy free5GC

第一次部署時，先建立 Namespace。

```bash
kubectl create namespace free5gc
```

透過 Helm 部署 free5GC。

```bash
helm install free5gc-helm \
    ./charts/free5gc \
    -n free5gc \
    -f values-eks.yaml --wait --timeout 10m
```

`--wait` 會等工作負載就緒，這裡最多等 10 分鐘。如果逾時，先從下面的清單找出尚未就緒的 Pod，用 `kubectl describe pod -n free5gc <POD_NAME>` 查看 Events，分辨是排程、掛載磁碟、拉取映像，還是程式啟動時遇到問題。

```bash
helm list -n free5gc
kubectl get pods -n free5gc -o wide
kubectl get svc -n free5gc
kubectl get pvc -n free5gc
```

如果 UPF Container 反覆重啟，可以用 `kubectl logs -n free5gc deploy/free5gc-helm-free5gc-upf-upf -c upf --previous` 查看上一次結束前的訊息。我就是在這裡看到 Step 4 提到的版本限制。

> 如果你也已經用舊映像部署過，先用 `helm status free5gc-helm -n free5gc` 確認沒有進行中的操作，修正 `values-eks.yaml` 後，執行 `helm upgrade free5gc-helm ./charts/free5gc -n free5gc -f values-eks.yaml --wait --timeout 10m` 更新既有的 Release。第一次就用 `v4.3.1` 安裝成功的話，可以跳過這一步。

#### 確認 UPF 可以轉送封包

先對照 `kubectl get pods -o wide`，確認 UPF 跑在前面標記的 `UPF_NODE`。接著回到 Step 5 留下來的問題，直接進到 UPF Pod 看它的轉送設定。

```bash
MSYS_NO_PATHCONV=1 kubectl exec -n free5gc deploy/free5gc-helm-free5gc-upf-upf -c upf -- \
    sh -c 'cat /proc/sys/net/ipv4/ip_forward; ip addr show upfgtp; iptables -t nat -S POSTROUTING'
```

第一行要看到 `1`，`upfgtp` 介面的旗標裡要有 `UP`。最後再找一下，有沒有像下面這樣，把來自 UE 網段、要從 `eth0` 送出的封包做 SNAT 的規則。

```text
-A POSTROUTING -s 10.60.0.0/16 -o eth0 -j MASQUERADE
```

#### 確認 SMF 和 UPF 已經連上

```bash
kubectl logs -n free5gc deploy/free5gc-helm-free5gc-smf-smf -c smf |
    grep -E 'PFCP Association|UPF IP not resolved|0\.0\.0\.0'
```

在 UPF 就緒後，確認 SMF 最新的紀錄中有 `Received PFCP Association Setup Accepted Response from UPF`，並且對得上目前的 UPF Pod IP。這代表 N4 的 PFCP Association 已經建立。

這次我還遇到一個情況。SMF 啟動時 UPF 還沒準備好，Log 出現 `UPF IP not resolved, using placeholder`。即使後來兩個 Pod 都是 `Running`，SMF 還是持續連到 `0.0.0.0`。**只有遇到這個情況**，才需要等 UPF 就緒後重新啟動 SMF，讓它重新解析位址。

```bash
kubectl rollout restart -n free5gc deploy/free5gc-helm-free5gc-smf-smf
kubectl rollout status -n free5gc deploy/free5gc-helm-free5gc-smf-smf --timeout=5m
```

再查一次上面的 SMF Log，確認收到回應後才繼續。如果之前已經啟動 UE，記得重新建立連線。

#### 確認 MongoDB 拿到 EBS 磁碟

檢查 MongoDB 的 PVC 是否使用 `gp3` 且狀態為 `Bound`。若 PVC 還在 `Pending`，可用 `kubectl describe pvc -n free5gc` 查看排程和磁碟建立事件。

在這個新建的 Namespace 裡，應該只有 MongoDB 申請的一張 PVC。確認它已經是 `Bound` 後，我們可以順著 PVC 找到 PV，再從 PV 的 `volumeHandle` 找到 AWS 上的 EBS Volume ID。把這幾個值記下來，清理時就能確認刪掉的是哪顆磁碟。

```bash
MONGO_PVC=$(kubectl get pvc -n free5gc -o jsonpath='{.items[0].metadata.name}')
MONGO_PV=$(kubectl get pvc -n free5gc "$MONGO_PVC" -o jsonpath='{.spec.volumeName}')
VOLUME_ID=$(kubectl get pv "$MONGO_PV" -o jsonpath='{.spec.csi.volumeHandle}')
save_lab MONGO_PVC MONGO_PV VOLUME_ID
aws ec2 describe-volumes --volume-ids "$VOLUME_ID" \
    --query 'Volumes[].[VolumeId,VolumeType,Size,AvailabilityZone,State]' --output table
```

### Step 9. Configure Subscriber Information

在 UE 註冊前，先讓核心網路認得這支手機。透過 Port Forwarding 將 WebConsole 的 Service 連到本機，保持這個終端機開啟。

```bash
kubectl port-forward -n free5gc svc/webui-service 5000:5000
```

用瀏覽器開啟 [http://localhost:5000](http://localhost:5000)。依照 [free5GC 的 WebConsole 教學](https://free5gc.org/guide/Webconsole/Create-Subscriber-via-webconsole/)，初次登入的預設帳號為 `admin`，密碼為 `free5gc`。這裡只透過本機 Port Forwarding 操作，請勿把使用預設密碼的 WebConsole 開放到 Internet。

點選 **SUBSCRIBERS**，先搜尋 `imsi-208930000000001`。如果已經有這筆 Subscriber，就核對設定，不要重複建立或重設序號。若查不到，再點選 **CREATE**，對照 [free-ran-ue Chart 的 values.yaml](https://github.com/free-ran-ue/fru-helm/blob/9f116c60cf96f896cacb5db1c6593d87398a5fb5/values.yaml) 裡的 UE 設定。

| 欄位 | 要核對的內容 |
|---|---|
| PLMN（行動網路識別碼） | `20893`，由 MCC `208` 和 MNC `93` 組成，gNB 和核心網路也要一致 |
| IMSI（用戶識別碼） | MCC、MNC 加上 MSIN `0000000001`，合起來是 `208930000000001`，對應的 SUPI 為 `imsi-208930000000001` |
| 認證方式及金鑰 | 使用 `5G_AKA`。Permanent Key 對照 `encPermanentKey`，Operator Code 類型選 `OPc`，對照 `encOpcKey` |
| AMF 及 SQN | AMF 為 `8000`，指的是 Authentication Management Field。SQN 的初始值為 `000000000023`，認證後序號會變動 |
| DNN（資料網路名稱） | `internet`，對應 Step 7 的 `dnnList` |
| S-NSSAI（網路切片識別碼） | SST `1`、SD `010203`，保留前面的零 |

這次實驗中，表單的預設值和 UE 設定剛好吻合，包括兩個金鑰，所以核對後直接按 **CREATE** 就可以了。回到清單，再用 SUPI 搜尋，確認只有一筆符合的資料，接著按 `Ctrl+C` 關閉 Port Forwarding。這些設定只用於模擬環境。

### Step 10. Deploy free-ran-ue

#### 先啟動 gNB，確認它找得到 AMF 和 UPF

這版 free-ran-ue Chart 預設會找多 UPF 架構中的 `iupf1`。Step 7 選的是單一 UPF，因此安裝前，先查一下核心網路實際建立的 Service。

```bash
kubectl get svc -n free5gc \
    free5gc-helm-free5gc-amf-amf-n2 \
    free5gc-helm-free5gc-upf-upf-service
```

Service 名稱前面的 `free5gc-helm` 是 Step 8 的 Release 名稱。Helm 在展開 gNB 的 Template 時會加上這個前綴，所以 `serviceName` 只填後半段。下方前兩個 `--set` 和這版 Chart 的預設值相同，列出來方便對照 Non-Multus 和 Release 名稱，第三個才是我們為單一 UPF 修改的設定。

```bash
helm install fru ./charts/free-ran-ue -n free5gc \
    --set global.gnb.multus.enabled=false \
    --set global.free5gcReleaseName=free5gc-helm \
    --set gnb.upf.n3if.serviceName=free5gc-upf-upf-service \
    --wait --timeout 10m

kubectl get pods -n free5gc -o wide
kubectl logs -n free5gc deploy/fru-freeranue-gnb -c gnb
```

先從 gNB 的 Log 確認出現 `N2 setup complete`，代表它和 AMF 完成 NG Setup。接著應該還會看到 `Connected to UPF` 和 `GNB started`。如果第一步就失敗，優先檢查 AMF 的 Service 名稱、SCTP 連線和 PLMN 設定。

另外，前面雖然固定了 Chart 版本，部分映像卻仍使用 `latest`。如果想記下這次實際拉到的版本，等 Pod 就緒後，可以用下面的指令查看各個 Container 的 `imageID`，其中也包含啟動時使用的 Init Container。

```bash
kubectl get pods -n free5gc -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{range .status.initContainerStatuses[*]}{"  "}{.name}{" "}{.imageID}{"\n"}{end}{range .status.containerStatuses[*]}{"  "}{.name}{" "}{.imageID}{"\n"}{end}{end}'
```

#### 再從終端機 A 啟動 UE

這個版本的 Chart 會自動啟動 gNB，UE Container 則會保持運行，等我們手動啟動模擬程式。依照 [free5GC 的 free-ran-ue 測試流程](https://free5gc.org/guide/quick-setup-helm/)，在終端機 A 執行以下指令。

```bash
kubectl exec -it -n free5gc deploy/fru-freeranue-ue -c ue -- \
    ./free-ran-ue ue -c config/ue.yaml
```

觀察這個終端機的輸出。這次實驗中，依序看到了 `Registration finished`、`PDU session establishment complete` 和 `UE tunnel device setup as ueTun0`。**保持程式執行**，接下來要從另一個終端機使用它建立的通道。

## 5. 從 UE 驗證到 Data Network 的連線

就算 `kubectl get pods` 顯示所有 Pod 都是 `Running`，也無法回答這兩個問題
- UE 拿到 5G Core 分配的 IP 了嗎？
- 送出去的封包真的有經過 UPF 嗎？

### UE Registration and PDU Session Establishment

在正式連上 5G 網路前會經過以下幾個簡略過的步驟
1. UE 會透過 gNB 向 AMF 發起 Registration Request，完成身分認證以及相關的 Registration Procedure。
2. UE 會建立 PDU Session，由 SMF 負責管理 Session，並透過 N4 Interface 在 UPF 中建立對應的封包處理規則。
3. 完成後，UE 就會取得一個由 5G Core 分配的 IP Address。

```mermaid
sequenceDiagram
    participant UE
    participant gNB
    participant AMF
    participant SMF
    participant UPF
    participant DN as Data Network

    UE->>gNB: Registration Request
    gNB->>AMF: NGAP Initial UE Message
    Note over UE,AMF: Authentication and Registration
    AMF-->>UE: Registration Accept

    UE->>AMF: PDU Session Establishment Request
    AMF->>SMF: Create SM Context
    SMF->>UPF: PFCP Session Establishment
    UPF-->>SMF: PFCP Session Establishment Response
    SMF-->>AMF: Session Information
    AMF-->>UE: PDU Session Establishment Accept

    UE->>gNB: ICMP Echo Request
    gNB->>UPF: GTP-U Encapsulated Packet
    UPF->>DN: ICMP Echo Request
    DN-->>UPF: ICMP Echo Reply
    UPF-->>gNB: GTP-U Encapsulated Packet
    gNB-->>UE: ICMP Echo Reply
```

上圖省略了部分 NF 之間的服務呼叫及 N2 Resource Setup 流程，主要用來呈現從 Registration 到 User Plane 封包轉送的關係。

### 從終端機 B 測試 UE 的資料通道

這次只有一個 UE Pod。我們另外開一個 Bash 終端機 B，切換到一開始存放 `lab.sh` 的目錄，載入相同的 AWS Profile 和 kubeconfig。先確認帳號以及目前的 Context 和終端機 A 一樣，再進到同一個 Pod。

```bash
source ./lab.sh
aws sts get-caller-identity
kubectl config current-context
kubectl exec -it -n free5gc deploy/fru-freeranue-ue -c ue -- sh
```

在 Container 裡執行以下指令。

```bash
ip addr show eth0
ip addr show ueTun0
ip route get 1.1.1.1
```

> 這裡會看到兩種不同來源的 IP。

Pod 啟動時，VPC CNI 已經替 `eth0` 分配一個 VPC 私有 IP，接著 UE 建好 PDU Session 後，free-ran-ue 才會建立虛擬通道介面 `ueTun0`，它的 IP 應該落在 `10.60.0.0/16`。這張介面由模擬器建立，和第 2 章提到用 Multus 接上另一個網段的用途不同。

> 這次實驗中，`ueTun0` 已經拿到 `10.60.0.0/16` 內的 IP，但 `ip route get 1.1.1.1` 仍然顯示 `dev eth0`。這是正常的，直接執行 `ping 1.1.1.1` 會走 Pod 的預設網路。

### 對照 UE 的 ping 和 UPF 的封包計數

如果兩張介面都能上網，要怎麼知道哪一組封包經過了 UPF？我們可以在送出封包前後，看看 UPF 的 `upfgtp` 介面收送了多少封包。

另外開一個本機終端機 C，和終端機 B 一樣，在實驗目錄執行 `source ./lab.sh`。先執行下面的指令，記下 `RX` 和 `TX` 各自的 `packets` 欄位。

```bash
kubectl get pods -n free5gc -o wide
kubectl exec -n free5gc deploy/free5gc-helm-free5gc-upf-upf -c upf -- ip -s link show upfgtp
```

接著回到終端機 B 的 UE Container，用 `-I` 指定介面，對同一個目的地各送五個封包。**兩行分開執行**，每執行完一行，就回到終端機 C 再查一次計數。比較期間要確認 UPF Pod 名稱和重啟次數都沒變。

```bash
ping -I eth0 -c 5 1.1.1.1
ping -I ueTun0 -c 5 1.1.1.1
```

這次實驗的結果如下。

| 查詢時間 | ping 回應 | RX packets | TX packets |
|---|---|---|---|
| 測試前 | — | 22 | 22 |
| 指定 `eth0` 後 | 5/5 | 22 | 22 |
| 指定 `ueTun0` 後 | 5/5 | 27 | 27 |

兩組都收到了回應，但只有指定 `ueTun0` 時，UPF 的收送計數才各增加了 5。第一組測的是 Pod 本身能不能上網，第二組才會走下圖的 UE 資料通道。

> 這裡只有一支 UE，也沒有其他測試流量，所以兩組的差異很明顯。介面計數器會累計所有經過的流量，只能輔助判斷封包路徑，無法追蹤個別封包。

```mermaid
flowchart LR
    UE["UE"] --> TUN["ueTun0"]
    TUN --> GNB["gNB"]
    GNB -->|"N3 / GTP-U"| UPF["UPF"]
    UPF -->|"N6 / IP"| NAT["VPC 網路出口<br/>NAT Gateway 與 Internet Gateway"]
    NAT --> DN["1.1.1.1"]
```

如果指定 `ueTun0` 卻沒有收到 ICMP Echo Reply，可以從最後一個成功的步驟往下查。

| 觀察結果 | 優先檢查 |
|---|---|
| gNB 完成 NG Setup，UE 註冊失敗 | 核對 WebConsole 與 UE 的 IMSI、認證金鑰及 OP / OPc |
| UE 已註冊，沒有 `ueTun0` | 查看終端機 A 的 PDU Session 結果、DNN、切片設定，以及 UE Container 的 TUN 裝置與權限 |
| `ueTun0` 有 IP，指定它卻 ping 不通 | 核對 gNB 的 N3 目的地、UPF 的轉送與 NAT、私有子網路由，並確認測試目標允許 ICMP |

如果原本可以連線，卻在 UPF Pod 重建後突然不通，記得再比對一次 gNB 使用的 N3 目的地和現在的 UPF Pod IP。這個 UPF Service 是 Headless Service，gNB 啟動時查到的 Pod IP 可能已經變了。如果仍指向舊的 IP，先停止 UE，在本機執行 `kubectl rollout restart -n free5gc deploy/fru-freeranue-gnb`，確認 gNB 重新完成 NG Setup 後，再啟動 UE。

## 6. Cleanup：清理實驗環境

測試結束後，在終端機 B 執行 `exit` 離開 UE Container，回到終端機 A 按 `Ctrl+C` 停止 UE。接下來都在本機執行。先回到存放 `lab.sh` 的實驗目錄，確認帳號、Region、VPC ID 及 Cluster 都屬於這次實驗。

```bash
cd "$LAB_DIR"
source ./lab.sh
aws sts get-caller-identity
echo "Region = $AWS_REGION, VPC = $VPC_ID"
kubectl config current-context
aws eks describe-cluster --name free5gc-eks \
    --query 'cluster.[arn,resourcesVpcConfig.vpcId]' --output table
```

**以下操作會刪除實驗資料，請先確認沒有其他人在使用這些資源。** 如果中途就停止實驗，回到原來的目錄載入 `lab.sh`，對照 `ids.sh` 和 AWS Console，只清理已建立的部分。尚未安裝 Helm Chart 可以跳過 6.1。即使 Cluster 沒有建成功，也要到 6.2 查詢是否留下 CloudFormation Stack。

### 6.1 先卸載應用程式，確認 MongoDB 的磁碟已刪除

還記得我們在 Step 6 設定的 `Delete` 嗎？它要等到 PVC 被刪掉才會生效，而卸載 Helm Release 後，MongoDB 的 StatefulSet 可能還留著 PVC。所以我們在 EBS CSI Driver 仍然運作時，先處理這顆磁碟。

若 Helm 安裝失敗，先用 `kubectl get pvc -n free5gc` 和 `kubectl get pv` 確認實際建立了什麼。已有 PV 就補做 Step 8 記錄 ID 的步驟。若從未建立 PV 和 EBS 磁碟，確認帳號和 Context 後，只執行下方卸載 Release 的兩行，並刪除尚未綁定的實驗用 PVC。若 PVC、PV 都已刪除，直接用先前記下的 `VOLUME_ID` 執行最後的 `describe-volumes` 查詢。

```bash
(
    set -eu
    [[ $(aws sts get-caller-identity --query Account --output text) == "$LAB_ACCOUNT" ]]
    [[ $(kubectl config current-context) == "arn:aws:eks:$AWS_REGION:$LAB_ACCOUNT:cluster/free5gc-eks" ]]
    [[ $(kubectl get pv "$MONGO_PV" -o jsonpath='{.spec.csi.volumeHandle}') == "$VOLUME_ID" ]]
    helm uninstall fru -n free5gc --ignore-not-found --wait
    helm uninstall free5gc-helm -n free5gc --ignore-not-found --wait
    kubectl delete pvc "$MONGO_PVC" -n free5gc --ignore-not-found --timeout=5m
    aws ec2 wait volume-deleted --volume-ids "$VOLUME_ID"
    aws ec2 describe-volumes --filters "Name=volume-id,Values=$VOLUME_ID" \
        --query 'Volumes[].VolumeId' --output json
)
```

下面幾組指令都用 `( ... )` 在子 Shell 裡執行，遇到錯誤就會停下來。上面最後一個查詢應該回傳 `[]`。如果沒看到這個結果，先檢查 `kubectl get pvc -n free5gc`、`kubectl describe pv "$MONGO_PV"` 和 EBS Volume 的狀態，等磁碟確實刪除後再往下做。

### 6.2 刪除 EKS Cluster 與 Managed Node Groups

如果 Cluster 還在，先執行下面這段。若尚未建立或已確認 Cluster 不存在，就直接查詢後面的兩份清單。

```bash
(
    set -eu
    [[ $(aws sts get-caller-identity --query Account --output text) == "$LAB_ACCOUNT" ]]
    [[ $(aws eks describe-cluster --name free5gc-eks \
        --query cluster.resourcesVpcConfig.vpcId --output text) == "$VPC_ID" ]]
    eksctl delete cluster --name free5gc-eks --region "$AWS_REGION" --wait
)
```

接著查詢 EKS Cluster 和 CloudFormation Stack。Step 6 由 eksctl 建立的 Pod Identity IAM Role 也會隨著對應的 Stack 移除。

```bash
aws eks list-clusters --query "clusters[?@=='free5gc-eks']" --output json
aws cloudformation describe-stacks \
    --query "Stacks[?starts_with(StackName, 'eksctl-free5gc-eks-')].[StackName,StackStatus]" \
    --output json
```

若只剩下 Stack，請到 CloudFormation 對照建立時間及 Resources，確認屬於本次實驗後再刪除。若出現 `DELETE_FAILED`，先從 Events 查看卡在哪個資源。**兩份清單都回傳 `[]` 才繼續**，避免讓仍在運作的 Node 失去對外連線。

### 6.3 清理 NAT Gateway、Elastic IP 及 VPC

這個 VPC 是我們在 Step 1 自己建立的，所以刪除 EKS Cluster 後還要另外清理。先定義一個函式，讓每一段清理指令都能核對帳號、VPC 和前面兩份清單。下方只處理 `ids.sh` 有記錄的資源，若建立成功但沒存到 ID，請先在 AWS Console 核對並補上，避免遺漏。

```bash
check_lab_vpc() {
    [[ ${LAB_ACCOUNT:-} =~ ^[0-9]{12}$ && ${VPC_ID:-} == vpc-* ]] || return 1
    [[ $(aws sts get-caller-identity --query Account --output text) == "$LAB_ACCOUNT" ]] || return 1
    [[ $(aws eks list-clusters --query "length(clusters[?@=='free5gc-eks'])" --output json) == 0 ]] || return 1
    [[ $(aws cloudformation describe-stacks \
        --query "length(Stacks[?starts_with(StackName, 'eksctl-free5gc-eks-')])" --output json) == 0 ]] || return 1
    [[ $(aws ec2 describe-vpcs --filters "Name=vpc-id,Values=$VPC_ID" \
        Name=tag:Name,Values=free5gc-vpc \
        --query 'Vpcs[0].VpcId' --output text) == "$VPC_ID" ]]
}
```

#### 先移除 NAT Gateway

如果還沒做到 Step 1.4，可以跳過 NAT Gateway 和 Elastic IP。若已送出刪除要求，直接等原來的 NAT Gateway [刪除完成](https://docs.aws.amazon.com/cli/latest/reference/ec2/wait/nat-gateway-deleted.html) 即可。

```bash
(
    set -eu
    check_lab_vpc
    [[ -n ${NAT_ID:-} ]] || exit 0
    state=$(aws ec2 describe-nat-gateways --filter "Name=nat-gateway-id,Values=$NAT_ID" \
        --query 'NatGateways[0].State' --output text)
    case "$state" in
        deleted|None) exit 0 ;;
        deleting) ;;
        available)
            [[ $(aws ec2 describe-nat-gateways --nat-gateway-ids "$NAT_ID" \
                --query 'NatGateways[0].VpcId' --output text) == "$VPC_ID" ]]
            aws ec2 delete-nat-gateway --nat-gateway-id "$NAT_ID" ;;
        *) echo "請先確認 NAT Gateway 的狀態：$state"; exit 1 ;;
    esac
    aws ec2 wait nat-gateway-deleted --nat-gateway-ids "$NAT_ID"
)
```

若等候逾時，先查 `aws ec2 describe-nat-gateways --nat-gateway-ids "$NAT_ID"`。若仍在 `deleting`，可以重跑這一段繼續等候。若建立時就進入 `failed`，請查看 `FailureMessage`，確認 AWS 已移除失敗的 NAT Gateway，別忘了另外釋放 Elastic IP。

#### 釋放 Elastic IP

即使只完成 `allocate-address`，也記得執行這一步。先確認這個 ID 屬於實驗申請的 Elastic IP，而且已經沒有關聯的網路介面。

```bash
(
    set -eu
    check_lab_vpc
    [[ -n ${EIP_ALLOC:-} ]] || exit 0
    [[ $(aws ec2 describe-addresses --filters "Name=allocation-id,Values=$EIP_ALLOC" \
        Name=tag:Name,Values=free5gc-eip \
        --query 'Addresses[?!AssociationId].AllocationId' --output text) == "$EIP_ALLOC" ]]
    aws ec2 release-address --allocation-id "$EIP_ALLOC"
)
```

#### 刪除 Subnet 和 Route Table

先刪除 Subnet，讓它們與 Route Table 的關聯一併解除。這裡會依照 ID 和 VPC 查詢現有的資源，略過沒建立或已經刪除的部分。

```bash
(
    set -eu
    check_lab_vpc
    for subnet in "${PRIVATE_A:-}" "${PRIVATE_B:-}" "${PUBLIC_A:-}" "${PUBLIC_B:-}"; do
        [[ -n "$subnet" ]] || continue
        id=$(aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC_ID" \
            "Name=subnet-id,Values=$subnet" --query 'Subnets[0].SubnetId' --output text)
        [[ "$id" == "$subnet" ]] || continue
        aws ec2 delete-subnet --subnet-id "$subnet"
    done
    for table in "${PRIVATE_RT:-}" "${PUBLIC_RT:-}"; do
        [[ -n "$table" ]] || continue
        id=$(aws ec2 describe-route-tables --filters "Name=vpc-id,Values=$VPC_ID" \
            "Name=route-table-id,Values=$table" --query 'RouteTables[0].RouteTableId' --output text)
        [[ "$id" == "$table" ]] || continue
        aws ec2 delete-route-table --route-table-id "$table"
    done
)
```

#### 移除 Internet Gateway 和 VPC

```bash
(
    set -eu
    check_lab_vpc
    if [[ -n ${IGW_ID:-} ]]; then
        id=$(aws ec2 describe-internet-gateways --filters "Name=internet-gateway-id,Values=$IGW_ID" \
            Name=tag:Name,Values=free5gc-igw --query 'InternetGateways[0].InternetGatewayId' --output text)
        if [[ "$id" == "$IGW_ID" ]]; then
            attached=$(aws ec2 describe-internet-gateways --internet-gateway-ids "$IGW_ID" \
                --query 'InternetGateways[0].Attachments[0].VpcId' --output text)
            if [[ "$attached" == "$VPC_ID" ]]; then
                aws ec2 detach-internet-gateway --internet-gateway-id "$IGW_ID" --vpc-id "$VPC_ID"
            elif [[ "$attached" != None ]]; then
                exit 1
            fi
            aws ec2 delete-internet-gateway --internet-gateway-id "$IGW_ID"
        fi
    fi
    aws ec2 delete-vpc --vpc-id "$VPC_ID"
)
```

如果出現 `DependencyViolation`，先檢查 VPC 裡的網卡和 Security Group。確認所屬資源，等 AWS 完成移除後，再重跑失敗的那一段。每個 VPC 都有一個 `default` Security Group，刪除 VPC 時會一併移除。

```bash
aws ec2 describe-network-interfaces --filters "Name=vpc-id,Values=$VPC_ID" \
    --query 'NetworkInterfaces[].[NetworkInterfaceId,Description,Status]' --output table
aws ec2 describe-security-groups --filters "Name=vpc-id,Values=$VPC_ID" \
    --query 'SecurityGroups[].[GroupId,GroupName]' --output table
```

最後再用一開始記下的 ID 查一次，只執行有建立該資源的查詢。NAT Gateway 刪除後，可能還會暫時查到 `deleted` 的紀錄，Elastic IP、Internet Gateway 及 VPC 的查詢都應該回傳 `[]`。若查詢報錯，就還不能確認已經清理完成。

```bash
aws ec2 describe-nat-gateways --filter "Name=nat-gateway-id,Values=$NAT_ID" \
    --query 'NatGateways[].State' --output json
aws ec2 describe-addresses --filters "Name=allocation-id,Values=$EIP_ALLOC" \
    --query 'Addresses[].AllocationId' --output json
aws ec2 describe-internet-gateways --filters "Name=internet-gateway-id,Values=$IGW_ID" \
    --query 'InternetGateways[].InternetGatewayId' --output json
aws ec2 describe-vpcs --filters "Name=vpc-id,Values=$VPC_ID" \
    --query 'Vpcs[].VpcId' --output json
```

## 7. 結語

從地端搬到 EKS，gNB 依舊透過 N2 找 AMF、透過 N3 把 UE 的資料送給 UPF。重要的是，我們要確認 VPC 裡的各個 Pod 能用對應的協定互通、UPF 所在的 EC2 已載入 gtp5g，並且 UE 的封包經過 UPF 和 VPC 出口後，回應也能順利送回來。

在這篇文章我們先只驗證一支 UE 的端到端連線，至於大量 UE 同時註冊時如何擴展 NF，以及 Node 故障時如何維持服務，也許之後會再寫一篇討論 5G Core 的擴展與高可用性。

## Reference

- [Helm — Using Helm](https://helm.sh/docs/intro/using_helm/)
- [free5GC — Quick Setup with Helm](https://free5gc.org/guide/quick-setup-helm/)
- [free5GC — Introduce Kubernetes and Deploy free5GC on Kubernetes with Helm](https://free5gc.org/blog/20230816/main/)
- [free5GC — Helm Deployment Guide](https://free5gc.org/guide/7-free5gc-helm/)
- [free5GC — free5gc-helm](https://github.com/free5gc/free5gc-helm)
- [free5GC — gtp5g](https://github.com/free5gc/gtp5g)
- [AWS — Amazon EKS Architecture](https://docs.aws.amazon.com/eks/latest/userguide/eks-architecture.html)
- [AWS — Amazon EKS Networking Best Practices](https://docs.aws.amazon.com/eks/latest/best-practices/networking.html)
- [AWS — Amazon VPC CNI](https://docs.aws.amazon.com/eks/latest/userguide/managing-vpc-cni.html)
- [AWS — Multus CNI on Amazon EKS](https://docs.aws.amazon.com/eks/latest/userguide/pod-multus.html)
- [AWS — Amazon EBS CSI Driver](https://docs.aws.amazon.com/eks/latest/userguide/ebs-csi.html)
- [free-ran-ue](https://github.com/free-ran-ue/free-ran-ue)
- [free-ran-ue — Helm Chart](https://github.com/free-ran-ue/fru-helm)
