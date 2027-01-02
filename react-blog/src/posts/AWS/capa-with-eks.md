---
title: Beyond Terraform：Managing Amazon EKS with Kubernetes Cluster API
date: 2026-11-29 10:00:00
tags: [AWS, kubernetes, EKS, CAPA]
---

## Table of Content

## Intro

K8s 作為容器管理，可以透過 Deployment 管理 Pod 的生命週期，當 Pod 意外消失時，Controller 會自動建立新的 Pod，使實際狀態符合預期狀態。但最近在做 HA 題目就探討到，如果是 Kubernetes Cluster 也掛掉了又該怎麼處理呢？有沒有可能透過相同的 Controller Pattern，管理 Kubernetes Cluster 的建立、Scaling、升級與刪除？

最近在看 Kubernetes Cluster API 的時候，發現還真的可以這樣做！從指定 EKS 的 Region、Kubernetes 版本、Worker Node 的機器規格，到壓測結束後把整個測試環境刪掉，都可以透過 `kubectl` 來操作。這篇筆記就來看看，當我下了 `kubectl apply -f shop.yaml` 之後，到底是誰幫我去 AWS 建立這些資源的？

![Management Cluster 裡的 CAPI 與 Infrastructure Controllers 管理兩個 Workload Cluster，兩個 Cluster 物件各自擁有對應的 MachineDeployment。](images/AWS/beyond-terraform/capi-concepts.svg)

*圖中以 MachineDeployment 為例，這些物件都放在 Management Cluster 裡，實際跑應用程式的 Worker Node 則在各自的 Workload Cluster 裡。後面建立 EKS Managed Node Group 時，會用到另一種資源 MachinePool。*

## 1. Kubernetes Managing Kubernetes

### 1.1 What Is Cluster API?

我一開始看到 Cluster API 這個名字的時候，第一個想到的就是平常下 `kubectl` 指令時會連到的 `kube-apiserver`。但回頭看上面那張圖，左邊已經有一個 `Cluster 1` 了，怎麼右邊又有一個 `Workload Cluster 1`？這兩個到底差在哪裡？

假設上圖中的 Workload Cluster 1 就是我們想在 AWS 上建立的 EKS Cluster，並將它命名為 `shop`，在實際建立 EKS 之前，我們會先在 Management Cluster 裡面建立一個名為 `shop` 的 `Cluster` 物件，也就是上圖左邊的 Cluster 1，用來描述我們想要建立的 Kubernetes Cluster。接著，CAPI 和 CAPA 的 Controller 會根據這個物件及其相關設定，逐步在 AWS 上建立對應的 EKS Cluster，也就是上圖右邊的 Workload Cluster 1。

因此，即使 AWS 上的 EKS 還在建立中，我們也已經可以透過 `kubectl get cluster shop` 查詢這個物件的狀態了！

```bash
kubectl get cluster shop -o yaml
```

這個指令查到的是左邊的 `Cluster` 物件，它跟平常用 `kubectl get deployment` 查到的 Deployment 一樣，它也有自己的 `spec` 和 `status`，所以即使右邊的 EKS 還沒建好，我就已經可以從左邊這個物件的 `status` 查看建立進度了！

那原本的 k8s 怎麼看得懂 `kind: Cluster`，又怎麼知道要去 AWS 幫我開機器？其實就是靠 CAPI。CAPI 是 Kubernetes SIG Cluster Lifecycle 底下的專案。安裝時會透過 Custom Resource Definition（CRD），讓 API Server 認得 `Cluster`、`MachineDeployment`、`MachinePool` 等資源。

那誰負責去 AWS 建立 EKS 呢？這部分就交給 Cluster API Provider AWS（CAPA）的 Controller。

```mermaid
sequenceDiagram
    participant CLI as 我的電腦
    participant API as API Server
    participant A as CAPA Controller
    participant AWS as AWS API

    CLI->>API: 安裝 CAPI 和 CAPA，註冊 CRD
    CLI->>API: kubectl apply -f shop.yaml
    API-->>A: 新增了 AWSManagedControlPlane 物件
    A->>AWS: CreateCluster
    AWS-->>A: CREATING
```

*Figure 1a. 當 kubectl 顯示 shop created 時，k8s 裡的 Cluster 物件已經建好了，AWS 上的 EKS 可能還在建立中。*

這邊把範圍縮小一點，來看壓測時很常遇到的兩個需求。假設我想把訂單服務從 6 個 Pod 增加到 10 個，跟把底下跑這些 Pod 的 EC2 從 3 台增加到 5 台，分別要改哪裡？

```mermaid
flowchart TB
  subgraph app["Workload Cluster 裡的訂單服務"]
    D["Deployment / orders<br/>replicas: 10"] --> R["ReplicaSet"] --> P["10 個 Pod"]
  end
  subgraph infra["透過 Management Cluster 調整 EKS 的機器數量"]
    M["MachinePool / shop-pool<br/>replicas: 5"] --> A["AWSManagedMachinePool"] --> N["EKS Managed Node Group"] --> E["ASG 維持 5 台 EC2"]
  end
```

*Figure 1b. 以 EKS Managed Node Group 為例，兩邊修改的欄位都叫做 replicas，單位卻不一樣。圖中省略了負責處理這些物件的 Controller。*

如果我在 EKS 裡把 `Deployment.spec.replicas` 改成 10，原本的三台機器又放不下新增的四個 Pod，在還沒安裝 Cluster Autoscaler 的情況下，就會看到有些 Pod 一直停在 `Pending`。這時候就算再把 10 改成 20，也只會有更多 Pod 在排隊。

要多開兩台機器，這次就要回到左邊的 Management Cluster，把 `MachinePool.spec.replicas` 從 3 改成 5。CAPA 會去更新 EKS Node Group 的目標容量，等新的 EC2 啟動、加入 EKS 後，原本排隊的 Pod 才有機會被分配到這兩台 Node 上。

不過講到這邊，好像少交代了一件事。如果我現在手邊只有一台裝好 Docker 的筆電，連 `shop` 都還沒建立，那第一個接收 `kubectl apply -f shop.yaml` 的 Management Cluster 又是從哪裡來的？

### 1.2 Management Cluster and Workload Cluster

平常我們會先有一個 Cluster，才有辦法對它下 `kubectl` 指令。所以要用 k8s 管理 k8s，還是得先有第一個 k8s。

這邊可以先用 [kind](https://kind.sigs.k8s.io/)（Kubernetes IN Docker）在自己的電腦上建立一個小型的 Cluster，並把 CAPI 以及負責跟 AWS 溝通的 Controller 部署在上面。接著把剛剛的 `shop.yaml` 套用到這個 Cluster，讓 Controller 幫我們到 AWS 上建立 EKS。

```mermaid
flowchart TD
  K["我的電腦<br/>kubectl apply -f shop.yaml"] --> API
  subgraph mgmt["Management Cluster / kind"]
    API["API Server"] --> C["CAPI、CAPA Controllers"]
  end
  C --> AWS["AWS API"]
  AWS --> S["Workload Cluster / shop<br/>訂單、購物車、付款服務"]
  AWS --> T["Workload Cluster / shop-test<br/>測試環境"]
```

*Figure 2. 同一個 Management Cluster 可以管理多個 Workload Cluster，兩個環境的應用程式各自部署在自己的 Cluster 裡。*

- **Management Cluster** 是放 CAPI 相關資源及 Controller 的地方。等等要修改的 `MachinePool` 就放在這邊。
- **Workload Cluster** 是被管理的 Cluster，也就是實際上會拿來跑電商平台的 EKS。

那我把筆電闔起來，大家就不能買東西了嗎？

已經建立好的 EKS 和 EC2 還在 AWS 上，EKS 裡的 Deployment Controller 也還是可以管理訂單服務的 Pod。只是跑在筆電裡的 CAPA 暫時沒辦法幫我們處理 EKS 的設定變更了。

有些做法會先用 kind 當作暫時的 Bootstrap Cluster，等長期使用的 Management Cluster 建好後，再透過 [clusterctl move](https://cluster-api.sigs.k8s.io/clusterctl/commands/move) 把管理所需的物件移過去。這篇為了方便觀察，從建立到刪除都會用同一個 kind，所以先不要把它刪掉。

### 1.3 Cluster API Provider Architecture

前面提到的 `Cluster` 跟 `MachinePool` 裡面都沒有 AWS。那如果今天我想在 AWS 上開的是 EC2，另外一個人想在 Azure 上開 VM，CAPI 怎麼知道要呼叫哪一家的 API？

這邊就會用到 Provider。以我們要建立的 Cluster 來看，可以把工作分成以下幾個部分。

| Provider | 以這次的 EKS 為例 |
| --- | --- |
| Core Provider | CAPI 負責處理 Cluster、MachinePool 等共用資源之間的關係及生命週期 |
| Infrastructure Provider | 處理 VPC、Subnet、Security Group 及機器等雲端資源 |
| Control Plane Provider | 透過 EKS API 建立及更新 Control Plane |
| Bootstrap Provider | 準備機器啟動後，加入 Kubernetes Cluster 所需要的設定 |

[Cluster API Provider AWS](https://github.com/kubernetes-sigs/cluster-api-provider-aws)（CAPA）在這邊除了提供 AWS Infrastructure Provider，也有 EKS Control Plane 和 Bootstrap 的實作。所以這幾個角色不一定要分別安裝四套不同的軟體。

## 2. Managing Amazon EKS with CAPA(cluster-api-provider-aws)

### 2.1 Amazon EKS Architecture

先不談 CAPI，平常若要從 AWS Console 建立 EKS，要先在 EKS 的頁面按下 Create cluster，選好 Kubernetes 版本、IAM Role、VPC 和 Subnet。

![EKS Console 建立 Cluster 的第二步 Specify networking，畫面中選了一個 VPC 和四個分布在兩個可用區的 Subnet。](images/AWS/beyond-terraform/eks-specify-networking-2026.png)

*第一步 Configure cluster 選好 Kubernetes 版本和 IAM Role 後，就會來到上圖的 Specify networking，選擇 VPC 和 Subnet。圖片取自 [AWS Containers Blog（2026 年 6 月）](https://aws.amazon.com/blogs/containers/amazon-eks-now-supports-control-plane-egress-through-your-vpc/)。*

等 Cluster 的狀態變成 `ACTIVE`，如果這時候就去執行 `kubectl get nodes`，會看到幾台機器？

以這邊沒有開啟 EKS Auto Mode、也還沒加入任何運算資源的環境來說，答案是 0 台。前面建立的是 AWS 幫我們維運的 Control Plane，而要讓訂單服務的 Pod 有地方可以跑，還要到 Compute 的頁面新增 Node Group。

```mermaid
flowchart TD
  CP["EKS Control Plane<br/>API Server、Scheduler ..."]
  NG["Managed Node Group / workers<br/>m5.large，Desired size = 3"] --> ASG["EC2 Auto Scaling Group"]
  ASG --> A["EC2 A"]
  ASG --> B["EC2 B"]
  ASG --> C["EC2 C"]
  A & B & C -. "kubelet 註冊 Node" .-> CP
```

*Figure 3. 以 EC2 作為 Data Plane 的 EKS Cluster。三台 EC2 啟動後，分別透過 kubelet 向同一個 API Server 註冊。*

假設其中一台 EC2 被終止，底下的 Auto Scaling Group（ASG）發現目前只有兩台，會再補一台回來，這時候即使完全沒有安裝 Kubernetes Cluster Autoscaler，ASG 本身也能做這件事，因為我們一開始就已經告訴它要維持三台了。

### 2.2 Mapping Cluster API Resources to AWS

接著把前面在 Console 填寫的資料，換成 CAPA 的寫法。建議可以先從下面這張圖的左邊開始看，等等 YAML 裡面出現的 `ref` 就是在描述這些物件之間的關係。

```mermaid
flowchart TD
  C["Cluster / shop"] -->|infrastructureRef| I["AWSManagedCluster / shop"]
  C -->|controlPlaneRef| CP["AWSManagedControlPlane / shop-cp"]
  CP --> E["EKS Cluster / shop<br/>Region、版本、網路設定"]
  M["MachinePool / shop-pool"] -->|clusterName| C
  M -->|infrastructureRef| MP["AWSManagedMachinePool / shop-pool"]
  M -->|bootstrap.configRef| B["NodeadmConfig / shop-pool"]
  MP --> G["EKS Managed Node Group / workers"]
  G -->|屬於| E
```

*Figure 4. 左邊是 CAPI 共用的資源，透過 kind 和 name 找到 CAPA 的實作。圖中三個名為 shop-pool 的物件可以同時存在，因為它們的 kind 不同。*

比較特別的是 `AWSManagedCluster`。照名字來看，我原本會預期 Region、VPC 這些資訊應該要填在這邊，但如果去翻 CAPA 的 [Managed Machine Pool 範本](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/templates/cluster-template-eks-managedmachinepool.yaml)，會發現它的 `spec` 竟然是空的！

在這個 Managed Control Plane 的架構下，`Cluster.spec.infrastructureRef` 仍然需要一個對應的 Infrastructure 物件。實際上跟建立 EKS 及網路有關的設定，可以在 `AWSManagedControlPlane.spec` 裡找到。所以看完 `AWSManagedCluster`，記得再順著 `controlPlaneRef` 往下找。

### 2.3 From MachinePool to EC2 Instances

假設我們希望平常先開 3 台 `m5.large`，活動期間最多可以擴充到 10 台，離峰時段則至少留 2 台。如果現在要把這四個值填回 Figure 4，分別會放在哪裡？

| 需求 | Management Cluster 裡的欄位 | AWS 端的設定 |
| --- | --- | --- |
| 目前希望有 3 台 | `MachinePool.spec.replicas` | `desiredSize` |
| 至少 2 台 | `AWSManagedMachinePool.spec.scaling.minSize` | `minSize` |
| 最多 10 台 | `AWSManagedMachinePool.spec.scaling.maxSize` | `maxSize` |
| 每台使用 m5.large | `AWSManagedMachinePool.spec.instanceType` | `instanceTypes` |

這也是為什麼前面要有兩個名字很像的 MachinePool。換到其他 Cloud Provider，我一樣可以描述需要三台機器，但 `m5.large` 這個規格就只有 AWS 看得懂了。

另外，這邊我們使用的是 Amazon Linux 2023（AL2023），所以 Bootstrap 的部分會看到 `NodeadmConfig`。CAPA 可以依照這份設定產生 Bootstrap Data，機器上則有 `nodeadm` 負責初始化。這個例子沒有另外指定 `AWSLaunchTemplate`，走的是 EKS Managed Node Group 預設的啟動流程。如果想要自己加 User Data，要再看 [Launch Template 的設定](https://docs.aws.amazon.com/eks/latest/userguide/launch-templates.html)，不能光看有產生 Bootstrap Secret，就認為 EC2 一定有讀到裡面的內容。

### 2.4 Self-Managed and Managed Worker Nodes

如果有去 CAPA 的 repo 搜尋 MachinePool，還會看到一個少了 Managed 的 `AWSMachinePool`。這兩種做法最後都可能在 EC2 的頁面看到 ASG，差別在哪裡？

```mermaid
flowchart LR
  M["MachinePool"] --> A["AWSMachinePool"]
  M --> B["AWSManagedMachinePool"]
  A -->|CAPA 管理| X["Launch Template、ASG"]
  B --> N["EKS Node Group"]
  N -->|EKS 管理| Y["Launch Template、ASG"]
```

*Figure 5. 同樣使用 EKS Control Plane，Worker Node 可以選擇自行管理或交給 EKS 管理，圖中是兩種不同的 infrastructureRef 寫法。*

如果希望自己控制 ASG 以及 EC2 的更新流程，可以選擇上面那條路。走下面這條路時，例如要更新 Node Group 使用的 AMI，CAPA 可以請 EKS 執行 Node Group Update，再由 EKS 協調底下機器的替換。

接下來的實作會使用第二種方式。

## 3. Provisioning and Managing an EKS Cluster

### 3.1 Preparing the Management Cluster

這邊用 Linux 和 Bash 來示範，先準備好 Docker、kind、kubectl 及 AWS CLI v2。另外還有兩個名字很像的 CLI，一個是管理 CAPI Provider 用的 [clusterctl](https://github.com/kubernetes-sigs/cluster-api/releases/tag/v1.13.6)，另一個是 CAPA 提供的 [clusterawsadm](https://github.com/kubernetes-sigs/cluster-api-provider-aws/releases/tag/v2.13.1)，等等會用它準備 AWS IAM 的設定。可以從連結下載對應作業系統及 CPU 架構的執行檔，核對 checksum 後放到 PATH 裡。


先開一個 Terminal，在一個新的目錄裡執行以下指令，後面會把這個視窗稱為 Terminal 1。

```bash
umask 077
export AWS_REGION=ap-northeast-1
export KUBECONFIG="$PWD/management.kubeconfig"

kind create cluster --name management --kubeconfig "$KUBECONFIG"
kubectl config current-context
kubectl get nodes
```

此時應該會看到 `kind-management`，底下只有一台 `management-control-plane`。這台 Node 就是本機的 Docker Container。

接下來有兩件事要處理。第一個是誰可以幫我到 AWS 上建立資源？另一個是建立好的 EKS Control Plane 以及底下的 EC2 要使用哪一個 IAM Role？先使用有權限建立 CloudFormation Stack 及 IAM 資源的身分，準備下面這份 `bootstrap-config.yaml`，這是給 `clusterawsadm` 看的設定檔，先不要拿去 `kubectl apply`。

```yaml
apiVersion: bootstrap.aws.infrastructure.cluster.x-k8s.io/v1beta1
kind: AWSIAMConfiguration
spec:
  eks:
    managedMachinePool:
      disable: false
```

特別把 `disable: false` 寫出來，是因為這個版本的 [預設設定](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/cmd/clusterawsadm/api/bootstrap/v1beta1/defaults.go) 會關閉 Managed Machine Pool 專用 Role 的建立。可以先用 `print-config` 查看預設值，再確認要建立或更新的 Stack 是否已經被其他環境使用。

```bash
aws sts get-caller-identity
clusterawsadm bootstrap iam print-config
clusterawsadm bootstrap iam create-cloudformation-stack --config bootstrap-config.yaml
```

等 Stack 建立完成，換成有 CAPA Controller 所需權限的 AWS Profile。下面的 `capa-controller` 是範例名稱，要換成自己設定好的 Profile，這邊要注意不要把剛剛用來建 IAM 的管理員身分也一起交給 Controller。

```bash
export AWS_PROFILE=capa-controller
aws sts get-caller-identity
export EXP_MACHINE_POOL=true
AWS_B64ENCODED_CREDENTIALS=$(clusterawsadm bootstrap credentials encode-as-profile --profile "$AWS_PROFILE")
export AWS_B64ENCODED_CREDENTIALS

clusterctl init --core cluster-api:v1.13.6 \
  --bootstrap kubeadm:v1.13.6 --control-plane kubeadm:v1.13.6 \
  --infrastructure aws:v2.13.1
unset AWS_B64ENCODED_CREDENTIALS

kubectl get pods -n capa-system
kubectl api-resources | grep -i machinepool
```

`EXP_MACHINE_POOL` 要在 `clusterctl init` 之前設定，因為 CAPA 在安裝時就會決定要不要啟用 MachinePool Controller。上面也安裝了 CAPI 預設的 kubeadm Providers，不過等等 `shop` 的 Control Plane 會指向 `AWSManagedControlPlane`。

另外 Base64 編碼過的 Credentials 一樣可以被還原，kubeconfig 也包含連線所需的資訊，這幾個檔案及變數都不要放到 Git 裡，如果用的是暫時性的 Credentials，記得留意有效期限，後面刪除資源時 CAPA 一樣需要 AWS 的權限。

### 3.2 Defining the Workload Cluster

接著把 Figure 4 的六個物件放到同一份 `shop.yaml`。這邊我們刻意把 AWS 上的 Node Group 取名為 `workers`，讓它跟 k8s 裡的 `shop-pool` 不同，等等下指令的時候比較好區分。

```yaml
apiVersion: cluster.x-k8s.io/v1beta1
kind: Cluster
metadata:
  name: shop
spec:
  clusterNetwork:
    pods:
      cidrBlocks: ["192.168.0.0/16"]
  infrastructureRef:
    apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
    kind: AWSManagedCluster
    name: shop
  controlPlaneRef:
    apiVersion: controlplane.cluster.x-k8s.io/v1beta2
    kind: AWSManagedControlPlane
    name: shop-cp
---
apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
kind: AWSManagedCluster
metadata:
  name: shop
spec: {}
---
apiVersion: controlplane.cluster.x-k8s.io/v1beta2
kind: AWSManagedControlPlane
metadata:
  name: shop-cp
spec:
  eksClusterName: shop
  region: ap-northeast-1
  sshKeyName: ""
  version: "v1.35.0"
  tokenMethod: aws-cli
---
apiVersion: cluster.x-k8s.io/v1beta1
kind: MachinePool
metadata:
  name: shop-pool
spec:
  clusterName: shop
  replicas: 3
  template:
    spec:
      clusterName: shop
      version: "v1.35.0"
      bootstrap:
        configRef:
          apiVersion: bootstrap.cluster.x-k8s.io/v1beta2
          kind: NodeadmConfig
          name: shop-pool
      infrastructureRef:
        apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
        kind: AWSManagedMachinePool
        name: shop-pool
---
apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
kind: AWSManagedMachinePool
metadata:
  name: shop-pool
spec:
  eksNodegroupName: workers
  amiType: AL2023_x86_64_STANDARD
  instanceType: m5.large
  scaling:
    minSize: 2
    maxSize: 10
---
apiVersion: bootstrap.cluster.x-k8s.io/v1beta2
kind: NodeadmConfig
metadata:
  name: shop-pool
spec: {}
```

這份 YAML 裡有兩種版本。一個是每份物件最上面的 `apiVersion`，要對應到 Management Cluster 上有安裝的 CRD，另一個是 `spec` 裡面的 `version`，才是想要建立的 Kubernetes 版本，這邊以 1.35 為例，操作前可以先確認 [EKS 支援的版本](https://docs.aws.amazon.com/eks/latest/userguide/kubernetes-versions.html) 和目標 Region，再一起調整 Control Plane 和 MachinePool 的設定。

```bash
kubectl apply --dry-run=server -n default -f shop.yaml
kubectl apply -n default -f shop.yaml
clusterctl describe cluster shop -n default
kubectl get awsmanagedcontrolplanes,awsmanagedmachinepools -n default
```

`kubectl apply` 很快就會回傳結果，但這時候 AWS 上可能連 VPC 都還在建立，可以一邊看 `clusterctl describe cluster`，一邊去 EKS Console 看什麼時候出現 `shop`，接著再點進去看 Compute 裡的 `workers`。

### 3.3 Accessing the Workload Cluster

假設現在 EKS 和 Node Group 都已經是 `ACTIVE` 了，回到剛剛的 Terminal 執行 `kubectl get nodes`，結果還是只有一台 `management-control-plane`，那麼另外三台跑去哪裡了？

```mermaid
flowchart LR
  T1["Terminal 1<br/>management.kubeconfig"] --> K["kind API Server"]
  K --> M["management-control-plane"]
  T2["Terminal 2<br/>shop.kubeconfig"] --> E["EKS API Server"]
  E --> N["3 個 Worker Nodes"]
```

*Figure 6. 兩邊下的指令都是 kubectl get nodes，差別在於 kubeconfig 指向哪一個 API Server。*

回到 Terminal 1，先從 Management Cluster 取得 EKS 的 kubeconfig。

```bash
kubectl get secrets -n default | grep shop
kubectl get secret shop-user-kubeconfig -n default \
  -o jsonpath='{.data.value}' | base64 --decode > shop.kubeconfig
```

這邊會發現除了 `shop-user-kubeconfig` 以外，還有另一個 `shop-kubeconfig`，前者是給我們使用的，後者是給 CAPI 在內部操作 Workload Cluster 用的，兩份的用途可以參考 [CAPA 的說明](https://cluster-api-aws.sigs.k8s.io/topics/eks/creating-a-cluster#kubeconfig)。接著在同一個目錄開 Terminal 2，使用已經獲准存取這個 EKS Cluster 且有權限列出 Node 的 IAM 身分，我們先假設這個 Profile 叫做 `shop-user`。

```bash
export AWS_PROFILE=shop-user
export AWS_REGION=ap-northeast-1
export KUBECONFIG="$PWD/shop.kubeconfig"
aws sts get-caller-identity
kubectl get nodes -o wide
```

還記得前面 YAML 有一行 `tokenMethod: aws-cli` 嗎？這份 kubeconfig 會透過 `aws eks get-token` 取得 Token，用到的是當下執行 kubectl 的 Terminal 裡 AWS CLI 使用的身分，所以就算兩個人拿到同一份檔案，也有可能一個人看得到 Node，另外一個人卻收到 Unauthorized 或 Forbidden。

### 3.4 Scaling Worker Nodes

假設 `shop` 今天晚上十二點有個特賣活動，在還沒安裝 Cluster Autoscaler 的情況下，我想在活動開始前先把三台機器增加到五台，要怎麼做呢？

回頭看一下 Figure 1b，這次要改的是 `MachinePool` 的 `replicas`。當初我們是在自己電腦上的 kind 建立 `shop-pool` 的，所以先回到 **Terminal 1**，把 `replicas` 從 3 改成 5。

```bash
kubectl patch machinepool shop-pool -n default --type merge \
  -p '{"spec":{"replicas":5}}'
kubectl get machinepool shop-pool -n default -o jsonpath='{.spec.replicas}{"\n"}'
```

這邊查到的 5 是我們希望有幾台機器，那 AWS 上真的已經有五台了嗎？在同一個視窗先查 `workers` 這個 Node Group 的 `desiredSize`，再拿 ASG 的名稱去查底下每台 EC2 的狀態。

> 這邊使用的 IAM 身分需要有查詢 EKS Node Group 和 ASG 的權限。

```bash
aws eks describe-nodegroup --cluster-name shop --nodegroup-name workers \
  --query 'nodegroup.[status,scalingConfig,resources.autoScalingGroups]'

ASG=$(aws eks describe-nodegroup --cluster-name shop --nodegroup-name workers \
  --query 'nodegroup.resources.autoScalingGroups[0].name' --output text)
aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "$ASG" \
  --query 'AutoScalingGroups[0].[DesiredCapacity,Instances[].LifecycleState]'
```

接著切到 **Terminal 2**，看看另外兩台機器加入 EKS 了沒。這邊跟上一節一樣下 `kubectl get nodes`，多加一個 `-w` 就可以繼續觀察 Node 的狀態變化。

```bash
kubectl get nodes -w
```

假設 `shop` 只有這一個 Node Group，把兩邊查到的結果放在一起看，過程中可能會看到下面幾種情況。

| 觀察時間點 | MachinePool replicas | EKS desiredSize | ASG 的 EC2 數量 | Ready Nodes |
| --- | ---: | ---: | ---: | ---: |
| 修改前 | 3 | 3 | 3 | 3 |
| kind 裡的 MachinePool 更新了 | 5 | 3 | 3 | 3 |
| 新的 EC2 啟動中 | 5 | 5 | 5 | 3 |
| 兩台都已加入且 Ready | 5 | 5 | 5 | 5 |

這邊比較有趣的是，明明在 EC2 Console 已經看得到五台機器了，回到 Terminal 2 卻可能還是只有三台！還記得 Figure 3 裡的 kubelet 嗎？CAPA 更新 Node Group 的 `desiredSize` 後，ASG 會再開兩台 EC2。等這兩台機器上的 kubelet 向 EKS 的 API Server 註冊，我們才會在 Terminal 2 看到新的 Node，而且剛加入時還可能是 `NotReady`。

> 那等五台都 `Ready` 了，訂單服務就會從 6 個 Pod 變成 10 個嗎？如果 `Deployment` 的 `replicas` 還是寫 6，多開兩台機器也一樣只有 6 個 Pod。

### 3.5 Upgrading and Cleaning up the Cluster

如果要升級 Kubernetes 版本，可以先確認目前的 Node Group 和 Control Plane 版本，以及 Add-on、使用到的 API 是否支援下一個版本。EKS Control Plane 一次只能升一個 minor version，例如 1.35 升到 1.36，所以可以先調整 `AWSManagedControlPlane.spec.version`，等 EKS 更新完成，再調整 `MachinePool.spec.template.spec.version`，並依照 [EKS 的升級流程](https://docs.aws.amazon.com/eks/latest/userguide/update-cluster.html) 檢查 Node 和 Add-on。

最後如果只是為了測試，記得把資源清掉！有另外部署 Service 或 Ingress 的話，先在 Terminal 2 移除測試用的服務，等相關的 Load Balancer 等資源清理完成，確認要保留的資料都已經備份，再回 Terminal 1 執行以下指令。

```bash
kubectl delete cluster.cluster.x-k8s.io shop -n default --wait=false
kubectl get clusters,awsmanagedcontrolplanes,awsmanagedmachinepools -n default
```

這邊最怕的是第一步就先下了 `kind delete cluster`。負責去 AWS 刪除資源的 Controller 和它的管理資料都在 kind 裡，先刪掉它，AWS 上的 EC2 可不會跟著本機的 Docker Container 一起消失。

等相關物件刪除完成，另外到 AWS 確認 EKS、ASG、EC2、NAT Gateway、EIP 等資源都已經依預期釋放，才執行 `kind delete cluster --name management`。前面建立 IAM 用的 CloudFormation Stack 有自己的生命週期，如果是這次測試專用的，確認沒有其他 Cluster 使用後再另外清理。

## 4. Conclusion

藉由 CAPA，我們可以透過 `kubectl` 建立、升級及刪除 EKS Cluster，也可以調整 Worker Node 的數量。

[下一篇](how-capa-detects-eks-node-group-scaling.md)會從 CAPA 的 source code 出發，介紹 Controller 如何呼叫 AWS API 管理 EKS Node Group，以及當 API 請求失敗時，Controller 會怎麼處理。

## 5. References

- [Cluster API Book](https://cluster-api.sigs.k8s.io/) 和 [CAPA 的 EKS 建立流程](https://cluster-api-aws.sigs.k8s.io/topics/eks/creating-a-cluster)
- [clusterawsadm 的 IAM 設定](https://cluster-api-aws.sigs.k8s.io/clusterawsadm/clusterawsadm_bootstrap_iam_create-cloudformation-stack) 和 [Credentials 設定](https://cluster-api-aws.sigs.k8s.io/clusterawsadm/clusterawsadm_bootstrap_credentials_encode-as-profile)
- [CAPA v2.13.1 的 Feature Gates](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/config/manager/manager.yaml) 和 [Node Group 的 Scaling 邏輯](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/pkg/cloud/services/eks/nodegroup.go#L464-L479)
- [Amazon EKS API – NodegroupScalingConfig](https://docs.aws.amazon.com/eks/latest/APIReference/API_NodegroupScalingConfig.html)
