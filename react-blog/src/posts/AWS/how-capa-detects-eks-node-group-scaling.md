---
title: How Does CAPA Know When an EKS Node Group Scales?
date: 2026-12-25 10:01:00
tags: [AWS, kubernetes, EKS, Cluster API, CAPA]
---


## Table of Content

## Intro

還記得[上一篇](capa-with-eks.md)我們在 Terminal 1 下的 `kubectl patch` 嗎？當時我們只把 kind 裡的 `MachinePool.spec.replicas` 從 3 改成 5，CAPA 就幫我們去 AWS 多開了兩台機器，那從我們下完指令到 CAPA 呼叫 AWS API，中間到底發生了什麼事？

這次我們反過來，不下 `kubectl patch`指令，而是讓跑在 EKS 上的 Cluster Autoscaler 根據 Pod 的需求自動擴容，會發現 AWS 那邊的目標台數已經變成 5 了，但跑在我電腦上的 CAPA 是怎麼知道 AWS 那邊變成 5 的？ 就算查到了，它又怎麼知道該把 kind 裡的 3 改成 5，還是把 AWS 上的 5 改回 3？

接下來這篇就從 [CAPA v2.13.1](https://github.com/kubernetes-sigs/cluster-api-provider-aws/tree/v2.13.1) 的 source code 出發，看看 Controller 怎麼跟 EKS 互動，以及當 AWS API 請求失敗時，Controller 會怎麼處理。

![](images/AWS/capa-under-the-hood/capa-eks.png)

*Figure 1. 左邊是跑在我電腦上的 CAPA，右邊是 EKS 的五台 Worker Node，其中兩台橘色的就是這次壓測時多開的機器。*


## 1. How Kubernetes Controllers Work

在正式開始介紹 CAPA 之前，先來帶幾個 CAPA 使用到的原理觀念。

### 1.1 Kubernetes Control Loop

假設今天要自己寫一個程式來幫我調整 EKS Node Group 的台數，我會怎麼寫呢？

最簡單的做法應該就是寫一個 for loop，每隔幾秒去 kind 看一下 `shop-pool` 的 `replicas` 寫多少，再去 AWS 查 `workers` 這個 Node Group 的 `desiredSize`。如果我在 kind 已經把 `replicas` 改成 5 了，AWS 那邊還是 3，就呼叫 AWS API 把 `desiredSize` 也改成 5。

這就是 Kubernetes 裡常看到的 [Control Loop](https://kubernetes.io/docs/concepts/architecture/controller/)。Controller 會反覆比對目前的狀態（Current State）和預期的狀態（Desired State），有差異的話就去調整。

```mermaid
flowchart LR
  A["讀取 kind 裡的 MachinePool / shop-pool<br/>replicas = 5"] --> B["查詢 EKS Node Group / workers<br/>取得目前的 desiredSize"]
  B --> C{"兩邊的台數一樣嗎？"}
  C -->|"不一樣，查到 3"| D["呼叫 AWS API<br/>把 desiredSize 改成 5"]
  C -->|"一樣，查到 5"| E["不用修改"]
  D --> F["等幾秒再查一次"]
  E --> F
  F --> A
  style A fill:#e5efff,stroke:#3971c6,color:#163968
  style B fill:#fff0d8,stroke:#cf801a,color:#673b00
```

*Figure 2. 以上面的 for loop 為例，假設下一圈查到的 `desiredSize` 已經是 5，就不用再呼叫 AWS API 修改台數了。*

不過這邊的範例只有一組 `MachinePool`，假設今天有一千組，照剛剛的寫法，每跑一圈就要去 AWS 問一千次。這時候如果我只改了 `default` 這個 Namespace 底下的 `shop-pool`，有沒有辦法讓 Controller 知道我改了哪一組，先去查這一組就好？

### 1.2 Watching Resources with Informers

接續上一小節的問題，這時候就要想辦法讓 Controller 知道具體變化狀況。

這邊就會用到 Kubernetes API 提供的 List 和 Watch，首先要透過 List 取得目前有哪些物件及對應的 `resourceVersion`，再從這個版本接著 Watch 後續的變動。例如我新增一組 MachinePool，或是把原本的 `replicas` 改成 5，API Server 就可以透過這條連線把事件送過來。

實作上可以透過 client-go 的 Informer 維護一份 Local Cache，處理 Watch 斷線後重新連線、必要時重新 List 等事情。這邊先以傳統的 List / Watch 流程來說明

```mermaid
sequenceDiagram
    participant C as Controller
    participant A as API Server
    C->>A: List
    A-->>C: MachinePool A、B、C + resourceVersion
    C->>A: Watch from resourceVersion
    A-->>C: MODIFIED B
    A-->>C: DELETED C
```

*Figure 3. Controller 先透過 List 取得 A、B、C 三組 MachinePool，再從拿到的 `resourceVersion` 接著 Watch，就能知道 B 被修改了、C 被刪除了。*

另外 Kubernetes 也支援透過 [Streaming Lists](https://kubernetes.io/docs/reference/using-api/api-concepts/#streaming-lists) 取得初始資料

### 1.3 Event Handlers and Workqueues

如果我先把 `replicas` 從 3 改成 5，發現改錯了，馬上又改成 4，Controller 一定會先幫我開兩台，再關掉一台嗎？

在這個 Controller 裡，Event Handler 放進 Workqueue 的 Request 主要是物件的 Namespace 和 Name，把它簡化成 Go 的寫法，大概會長這樣。

```go
req := reconcile.Request{
    NamespacedName: types.NamespacedName{
        Namespace: "default",
        Name:      "shop-pool",
    },
}
```

會發現這裡面根本沒有 3、5、4！同一個 Key 在 Queue 裡等待時，重複的通知可以合併，而如果 Worker 取出來的時候，Cache 裡面已經是 4，就有可能直接以 4 為目標。

### 1.4 Reconciliation

剛剛說 Request 裡面只有 `default/shop-pool`，那 Controller 怎麼知道最後要開幾台機器？

這時候就要來看 Worker 拿到 Request 後執行的 `Reconcile()` 了。假設我剛剛把 `replicas` 從 3 改成 5，又馬上改成 4，等 CAPA 來查的時候，kind 裡已經是 4，EKS 那邊卻還是 3。

```mermaid
sequenceDiagram
  participant K as kind 裡的 MachinePool
  participant C as CAPA Controller
  participant E as EKS Node Group
  Note over K,E: 第一次 Reconcile()
  C->>K: shop-pool 希望有幾台？
  K-->>C: replicas = 4
  C->>E: workers 目前設定幾台？
  E-->>C: desiredSize = 3
  C->>E: 把 desiredSize 改成 4
  Note over K,E: 過一陣子，同一組 shop-pool 再次執行 Reconcile()
  C->>K: 再查一次 shop-pool
  K-->>C: replicas = 4
  C->>E: 再查一次 workers
  E-->>C: desiredSize = 4
  Note over C: 兩邊都是 4，這次不用改台數
```

*Figure 4. 同一組 `shop-pool` 執行兩次 `Reconcile()`，只有第一次需要修改 EKS Node Group 的目標台數。*

這邊會發現我們明明有把 `replicas` 改成 5，整張圖卻一次都沒出現 5！因為 CAPA 每次都會重新查兩邊的設定，再決定這次要不要改，而這個比對和調整的過程就叫做 Reconciliation。

回頭看 1.1 的 for loop，跑一圈就好比執行一次 `Reconcile()`。即使第二次什麼都沒改，也算是跑完一圈了。

> Figure 3 裡面 Watch 的對象是 Kubernetes API Server，所以如果我現在直接修改 ASG，並不會因此在 kind 裡面多出一筆 `MachinePool Modified` 的事件。

那什麼時候才會發現 AWS 那邊改了？我們先往下看這個 Controller 到底註冊了哪些 Watch。

## 2. How CAPA Manages EKS

前面介紹完 Kubernetes Controller 的運作原理，接下來就實際打開 CAPA 的 Source Code，看看從我們下完 `kubectl patch` 指令，到 AWS 上的 EKS Node Group 開始更新，中間到底發生了哪些事情。

### 2.1 What Triggers Reconciliation?

還記得前面提到 Controller 可以透過 Watch 得知 Kubernetes Resource 的變動嗎？但一個 Kubernetes Cluster 裡面有這麼多種 Resource，CAPA 怎麼知道自己要 Watch 哪些物件，又有哪些變動需要觸發 Reconciliation 呢？

這邊就會牽涉到 Controller Registration。以這篇的 `AWSManagedMachinePool` Controller 為例，CAPA 啟動時就會先註冊這個 Controller，指定它要 Watch 哪些物件，以及收到事件後要把哪一筆 Request 放進 Workqueue。

在 CAPA 的主程式 [main.go](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/main.go) 搜尋 `AWSManagedMachinePoolReconciler`，可以看到它被包在 `feature.Gates.Enabled(feature.MachinePool)` 這個判斷裡，這也呼應了上一篇在安裝 Provider 前特別設定的 `EXP_MACHINE_POOL=true`。

這邊 CAPA 使用 [controller-runtime](https://github.com/kubernetes-sigs/controller-runtime) 提供的 Manager 管理這些 Controller 共用的 Client、Cache 以及啟動流程。接著進到 [SetupWithManager()](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/exp/controllers/awsmanagedmachinepool_controller.go#L65-L87)，省略 Options 及 Filter 後，可以看到下面三個物件。

```go
return ctrl.NewControllerManagedBy(mgr).
    For(&expinfrav1.AWSManagedMachinePool{}).
    Watches(&clusterv1.MachinePool{},
        handler.EnqueueRequestsFromMapFunc(machinePoolToInfrastructureMapFunc(gvk))).
    Watches(&ekscontrolplanev1.AWSManagedControlPlane{},
        handler.EnqueueRequestsFromMapFunc(managedControlPlaneToManagedMachinePoolMap)).
    Complete(r)
```

其中 `For()` 指定這個 Controller 主要處理的是 `AWSManagedMachinePool`。

看到這邊大家可能會有個疑問，`For()` 裡面指定的明明是 `AWSManagedMachinePool`，那為什麼上一篇我們只修改了 `MachinePool` 的 `replicas`，一樣可以觸發這個 Controller，讓 AWS 多開兩台機器呢？

```mermaid
flowchart TD
  A["AWSManagedMachinePool<br/>shop-pool"] --> Q["Request<br/>default/shop-pool"]
  M["MachinePool<br/>shop-pool"] -->|infrastructureRef| Q
  C["AWSManagedControlPlane<br/>shop-cp"] --> F["找出對應的 Managed Machine Pools"]
  F --> Q
  F -. "如果還有另一組" .-> Q2["Request<br/>default/batch-pool"]
```

*Figure 5. 三種物件的變更都有機會觸發同一個 Reconciler。如果一個 EKS 底下有多組 Node Group，一次 Control Plane 的變更也可能產生多個 Request。*

這就是第一個 `Watches()` 裡的 Map Function 在做的事。當我們修改 `MachinePool` 時，它會順著 `infrastructureRef` 找到對應的 `AWSManagedMachinePool`，再把這個物件的 Namespace 和 Name 放進 Workqueue。

上一篇為了方便把兩個 Pool 都取名為 `shop-pool`，如果今天把 `AWSManagedMachinePool` 改名為 `shop-infra`，也一起修改 `infrastructureRef.name`，這個 Controller 要處理的 Key 就會是 `default/shop-infra`。

### 2.2 How Does CAPA Communicate with AWS?

前面我們已經知道哪些物件的變動會觸發 Controller 了，但 Worker 從 Workqueue 拿到的 Request 裡面只有 `default/shop-pool`，它怎麼知道要去 AWS 的哪個 Region，查詢哪一個 EKS Cluster 底下的 Node Group 呢？

接下來就進到 [Reconcile()](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/exp/controllers/awsmanagedmachinepool_controller.go#L89-L195)，這邊就是 `AWSManagedMachinePool` Controller 處理每一筆 Request 的入口。

Controller 會先取得這次操作需要的 Kubernetes Resources，把這些物件和會用到的 Client 整理在一起，建立這次 Reconcile 使用的 Scope。接著就交給 `NodegroupService` 處理 EKS Node Group 的建立、查詢及更新，最後透過 AWS SDK 呼叫 AWS API。

```mermaid
flowchart TD
  R["AWSManagedMachinePoolReconciler.Reconcile"] --> S["NewManagedMachinePoolScope"]
  S --> D{"有 DeletionTimestamp？"}
  D -->|有| X["reconcileDelete → ReconcilePoolDelete"]
  D -->|沒有| N["reconcileNormal"]
  N --> P["NodegroupService.ReconcilePool"]
  P --> I["reconcileNodegroupIAMRole"]
  I --> G["reconcileNodegroup"]
  G --> SDK["EKS Client / DescribeNodegroup"]
```

*Figure 6. 從 Controller 追到 AWS SDK。這邊只畫出查詢 Node Group 會經過的流程，略過部分前置條件和 Launch Template 的處理。*

還記得上一篇的 `shop.yaml` 嗎？`AWSManagedControlPlane` 裡的 `region` 和 `eksClusterName` 分別填了 `ap-northeast-1` 和 `shop`，而 `AWSManagedMachinePool` 裡的 `eksNodegroupName` 則是 `workers`。所以即使 Request 裡面只有 `default/shop-pool`，CAPA 還是可以從這些物件找到要去哪裡查、查哪一組機器。

接著在 `reconcileNormal()` 裡面可以看到 CAPA 把剛剛建立的 Scope 傳給 `NewNodegroupService()`，再呼叫 `ReconcilePool()`。這邊先省略中間處理 Launch Template 的部分。

```go
ekssvc := eks.NewNodegroupService(machinePoolScope)
// ...
if err := ekssvc.ReconcilePool(ctx); err != nil {
    // 將這次處理的物件名稱和錯誤一起往上傳
}
```

所以後面看到 `s.scope.MachinePool` 時，可以直接把它想成上一篇用來設定 `replicas` 的物件，而看到 `s.scope.ManagedMachinePool`，則是放 `instanceType`、`scaling` 的那份 AWS 設定。

順著 `ReconcilePool()` 點進 [eks.go](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/pkg/cloud/services/eks/eks.go)，先確認 IAM Role，再進到 [nodegroup.go](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/pkg/cloud/services/eks/nodegroup.go#L513-L580) 的 `reconcileNodegroup()`。

還記得上一篇在 Terminal 1 下的這個指令嗎？

```bash
aws eks describe-nodegroup --cluster-name shop --nodegroup-name workers \
  --query 'nodegroup.[status,scalingConfig.desiredSize]'
```

我們在 Terminal 裡用 AWS CLI 查，CAPA 則是透過 AWS SDK 呼叫 `DescribeNodegroup`，這兩邊帶入的都是 Cluster 的名稱 `shop` 和 Node Group 的名稱 `workers`。假設這次查到的是 `ACTIVE` 和 5，就代表這組 Node Group 目前的目標台數是 5，至於有幾台 Node 已經 `Ready`，還是要回到 Terminal 2 下 `kubectl get nodes` 才知道。

### 2.3 How Does CAPA Know When an AWS Operation Is Complete?

如果有從 AWS Console 建立過 EKS Node Group，應該會發現按下 Create 後，通常還需要等幾分鐘，Node Group 的狀態才會從 `CREATING` 變成 `ACTIVE`。

那麼透過 AWS SDK 呼叫 `CreateNodegroup` 的時候，這個 Function 也會等到 Node Group 變成 `ACTIVE` 才 return 嗎？其實 AWS 接受建立請求後就可以回傳結果了，這時候 Node Group 可能還在 `CREATING`。但 CAPA 後續還需要取得更新後的 Node Group 資訊，那它要怎麼知道什麼時候可以繼續往下執行呢？

當 CAPA 查到 Node Group 的狀態是 `CREATING` 或 `UPDATING`，就會進到 [waitForNodegroupActive()](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/pkg/cloud/services/eks/nodegroup.go#L630-L669)。這邊用到的是 AWS SDK 提供的 Waiter，它會定期呼叫 `DescribeNodegroup`，直到 Node Group 變成 `ACTIVE`、遇到無法繼續重試的錯誤或超過等待時間。

```mermaid
sequenceDiagram
  participant C as CAPA
  participant W as SDK Waiter
  participant E as Amazon EKS
  C->>E: CreateNodegroup
  E-->>C: CREATING
  C->>W: WaitUntilNodegroupActive
  loop 狀態尚未符合條件
    W->>E: DescribeNodegroup
    E-->>W: CREATING
    W->>W: 等待下一次查詢
  end
  W->>E: DescribeNodegroup
  E-->>W: ACTIVE
  W-->>C: err = nil
  C->>E: DescribeNodegroup
  E-->>C: Nodegroup
  C->>C: setStatus
```

*Figure 7. 以建立 Node Group 為例，Waiter 等到 `ACTIVE` 後，CAPA 會再查一次 Node Group。*

不過仔細看一下 Figure 7，Waiter 明明已經查到 `ACTIVE` 了，為什麼 CAPA 還要再查一次？點進 [AWS SDK for Go v2 的 api_op_DescribeNodegroup.go](https://github.com/aws/aws-sdk-go-v2/blob/service/eks/v1.64.0/service/eks/api_op_DescribeNodegroup.go#L231-L240)，會看到兩個名字很像的函式，`Wait()` 及 `WaitForOutput()`。

```go
_, err := w.WaitForOutput(ctx, params, maxWaitDur, optFns...)
return err
```

這兩行就是 `Wait()` 裡面做的事情。左邊的底線丟掉的，剛好是最後一次查詢成功時拿到的 `DescribeNodegroupOutput`。

這邊要注意的是，雖然 Waiter 已經確認 AWS 上的 Node Group 變成 ACTIVE 了，但 Wait() 只會回傳 error，並沒有把最後一次查詢到的 Node Group 資訊回傳給 CAPA。因此 CAPA 如果想取得最新的 Node Group 資訊，就需要再呼叫一次 DescribeNodegroup。

## 3. Synchronizing Desired Capacity

前面我們已經知道 CAPA 怎麼取得 AWS 上的 Node Group 資訊了，那如果這次查到的數量跟本機設定的不一樣呢？假設 AWS 上的 `desiredSize` 是 5，但本機 kind 裡的 `MachinePool.spec.replicas` 還是 3，CAPA 到底會以哪一邊的數字為準呢？接下來就來看看 CAPA 是怎麼決定同步的方向，以及怎麼樣讓兩邊的設定保持一致

### 3.1 Who Determines the Desired Capacity?

還記得[上一篇](capa-with-eks.md)我們是透過修改 `MachinePool.spec.replicas`，讓 AWS 上的機器從 3 台增加到 5 台嗎？

假設這次我們已經在 EKS 上部署好 [Cluster Autoscaler](https://docs.aws.amazon.com/eks/latest/best-practices/cas.html)（CA），希望根據 Pod 的需求自動擴充機器。這時候我們可以在 Terminal 2 把訂單服務的 Pod 從 6 個增加到 10 個。

> 如果你也有跟著操作，記得先把底下的 Annotation 加到 `MachinePool` 上，至於為什麼要加，我們等等就會看到了。

```bash
kubectl scale deployment orders --replicas=10
```

假設一台機器只能容納兩個訂單服務的 Pod，原本的三台機器就放不下新增的四個 Pod。這時候 CA 會把 AWS 上的 Auto Scaling Group（ASG）的目標台數從 3 調到 5，讓它多開兩台機器。

但這邊有一個問題，我們從頭到尾都沒有修改 `MachinePool.spec.replicas`，所以它還是 3。照 1.1 的 Control Loop 邏輯，CAPA 不就又會把 CA 剛剛多開的兩台機器關掉了嗎？所以在讓 CA 接手處理 Scaling 前，我們會先在 `MachinePool` 的 `metadata` 裡加上這個 **Annotation**，告訴 CAPA 這組機器的台數已經交給 **External Autoscaler** 管理了，這邊指的就是 CA。

```yaml
metadata:
  annotations:
    cluster.x-k8s.io/replicas-managed-by: "true"
```

```mermaid
flowchart TD
  subgraph MG["Management Cluster（kind）"]
    MP["MachinePool / shop-pool<br/>replicas = 3 → 5"]
    CAPA["CAPA Controller"]
    MP -->|"讀取 Annotation"| CAPA
    CAPA -->|"⑤ 寫回 replicas"| MP
  end

  subgraph AWS["AWS"]
    subgraph EKS["Workload Cluster（EKS）"]
      D["Deployment / orders<br/>replicas = 6 → 10"] --> POD["新增的 4 個 Pod<br/>因資源不足無法排程"]
      CA["Cluster Autoscaler<br/>（External Autoscaler）"]
      POD -->|"① CA 發現 Pod 無法排程"| CA
    end
    ASG["Auto Scaling Group<br/>DesiredCapacity = 5"]
    NG["EKS Managed Node Group<br/>desiredSize = 5"]
    EC2["EC2 Worker Nodes<br/>3 台 → 5 台"]
    CA -->|"② 調整目標台數"| ASG
    ASG -->|"啟動兩台 EC2"| EC2
    ASG -.->|"③ EKS 同步目標台數"| NG
  end
  CAPA -->|"④ 呼叫 DescribeNodegroup"| NG
  style CAPA fill:#326ce5,stroke:#204aab,color:#fff
  style CA fill:#ffe2b7,stroke:#bd6810,color:#673b00
  style MP fill:#e5efff,stroke:#3971c6,color:#163968
  style ASG fill:#fff0d8,stroke:#cf801a,color:#673b00
  style NG fill:#fff0d8,stroke:#cf801a,color:#673b00
```

*Figure 8. 我們指定的是 10 個 Pod，至於要開到 5 台機器，則是 CA 根據這個例子裡的資源需求算出來的。CAPA 透過 EKS 取得目標台數，兩個 Controller 不需要直接溝通。*

還記得 2.2 的 Figure 6 嗎？前面我們一路追到 `reconcileNodegroup()`，取得 EKS Node Group 的資訊後，繼續往下看[原始碼](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/pkg/cloud/services/eks/nodegroup.go#L545-L556)，就會看到 CAPA 如何決定同步的方向。這邊先省略 Log。

```go
if annotations.ReplicasManagedByExternalAutoscaler(s.scope.MachinePool) {
    ngDesiredCapacity := ng.ScalingConfig.DesiredSize
    if *s.scope.MachinePool.Spec.Replicas != *ngDesiredCapacity {
        s.scope.MachinePool.Spec.Replicas = ngDesiredCapacity
        if err := s.scope.PatchCAPIMachinePoolObject(ctx); err != nil {
            return err
        }
    }
}
```

其中 [`ReplicasManagedByExternalAutoscaler()`](https://github.com/kubernetes-sigs/cluster-api/blob/v1.13.4/util/annotations/helpers.go#L68-L71) 就是用來檢查剛剛設定的 Annotation。

當判斷成立時，CAPA 就會以 AWS 上的 `desiredSize` 為準，並透過 `PatchCAPIMachinePoolObject()` 將 kind 裡的 `MachinePool.spec.replicas` 從 3 更新為 5。

### 3.2 How Does CAPA Detect AWS-side Changes?

看到這邊就知道 5 是誰寫回去的了。不過回頭看 Figure 5，CAPA Watch 的三種物件裡，根本就沒有 AWS 的 Auto Scaling Group（ASG）啊！那 CA 改完台數後，誰會通知 CAPA 再去查一次？

```mermaid
sequenceDiagram
  participant CA as Cluster Autoscaler
  participant A as AWS ASG
  participant E as Amazon EKS
  participant C as CAPA
  participant K as kind 裡的 MachinePool
  CA->>A: 把 DesiredCapacity 從 3 改成 5
  E->>A: 定期同步目標台數
  A-->>E: DesiredCapacity = 5
  Note over C: 下一次處理 shop-pool
  C->>E: DescribeNodegroup
  E-->>C: desiredSize = 5
  C->>K: 把 replicas 從 3 改成 5
```

*Figure 9. 假設這次 CAPA 查詢時，EKS 已經同步了 ASG 的目標台數*

把 Figure 9 拆開來看，CA 改完 ASG 的目標台數後，還要等兩件事情。

1. EKS 會定期同步底下 ASG 的容量，過一段時間後，透過 `DescribeNodegroup` 才看得到更新過的 [`desiredSize`](https://docs.aws.amazon.com/eks/latest/APIReference/API_NodegroupScalingConfig.html)。
2. CAPA 還要有機會再執行一次 Reconcile，讀到這份資料。

除了 Figure 5 的物件發生變動，Informer 的定期 Resync 也提供了重新處理的機會。這個版本 CAPA 的 [`--sync-period`](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/main.go#L656-L659) 預設為 10 分鐘。Resync 可以針對 Cache 裡既有的物件重新送出通知，並不需要有人先在 kind 裡執行 `kubectl patch`。

所以如果我剛好在 ASG 改完後一秒鐘觸發了 Reconcile，卻還是讀到 3，也滿合理的。反過來也不能保證等滿 10 分鐘就一定會變 5，還要看 EKS 同步、事件過濾、Queue 裡有多少工作，以及後面的 API 呼叫有沒有成功。

## 4. When Reconciliation Fails

前面我們已經知道 CAPA 如何透過 Reconciliation 同步 Kubernetes 和 AWS 上的資源狀態了，但這些例子都假設 AWS API 能夠成功回傳結果。那如果今天 CAPA 在呼叫 AWS API 的過程中發生錯誤，我們要怎麼知道這次 Reconciliation 失敗了？Controller 又會怎麼處理呢？

接下來會在 4.1 和 4.2 分別為大家解答這兩個問題。

### 4.1 Checking the Node Group Condition

假設 CAPA 上一次呼叫 `DescribeNodegroup` 時剛好 Timeout 了，我要去哪裡看這個錯誤呢？

還記得上一篇有兩個物件都叫做 `shop-pool` 嗎？剛剛我們看的是 `MachinePool` 上的台數，這邊換成查 `AWSManagedMachinePool` 上的 `EKSNodegroupReady` 這個 Condition。下面這行指令只會讀出 CAPA 已經記錄在 kind 裡的狀態，不會觸發 CAPA 再去查一次 AWS。

```bash
kubectl get awsmanagedmachinepool shop-pool -n default \
  -o jsonpath='{.status.conditions[?(@.type=="EKSNodegroupReady")]}{"\n"}'
```

如果我們的 Node Group 已經 Ready 了，查到的 `status` 可能就是 `True`。

回到剛剛的例子，如果 CAPA 記錄的是這次 Timeout，我們會看到 `status` 是 `False`、`reason` 是 `EKSNodegroupReconciliationFailed`。不過光看 `reason` 只知道 Reconciliation 失敗了，還要再到 `message` 才知道是呼叫 `DescribeNodegroup` 時 Timeout 了。

### 4.2 Retrying a Reconcile Request

那這次查詢 Timeout 了，我們需要重新下 `kubectl apply -f shop.yaml`，CAPA 才會再去查一次嗎？

我們先回到 [reconcileNodegroup()](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/pkg/cloud/services/eks/nodegroup.go#L513-L517)，看看這次 CAPA 執行到哪裡就停下來了。

```go
ng, err := s.describeNodegroup(ctx)
if err != nil {
    return errors.Wrap(err, "failed to describe nodegroup")
}
```

結果會發現當 `describeNodegroup()` 回傳 error 時，`reconcileNodegroup()` 在這邊就直接 return 了，而且連 3.1 提到的 `PatchCAPIMachinePoolObject()` 都還沒執行到，導致 kind 裡的 `replicas` 還是 3。[ReconcilePool()](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/pkg/cloud/services/eks/eks.go#L110-L121) 收到這個 error 後，會把失敗原因記錄在 4.1 查到的 Condition 裡，最後 `Reconcile()` 會把這個 error 回傳給 controller-runtime。

這邊就用到 1.3 提到的 Workqueue 了。當 [controller-runtime](https://github.com/kubernetes-sigs/controller-runtime/blob/v0.23.3/pkg/internal/controller/controller.go#L479-L495) 收到這類 error，就會把 `default/shop-pool` 這筆 Request 重新排回 Queue，透過 Rate Limiter 控制重試的頻率，所以我們不用重新 apply。

```mermaid
flowchart LR
  subgraph CTRL["CAPA Controller"]
    subgraph RT["controller-runtime"]
      Q[["Workqueue<br/>default/shop-pool"]]
      W["Worker"]
      L["Rate Limiter"]
      Q -->|"取出 Request"| W
      W -->|"出錯時重新排入"| Q
      Q -.->|"查詢重試間隔"| L
    end
    R["CAPA Reconciler"]
    W -->|"呼叫 Reconcile()"| R
    R -.->|"回傳 error"| W
  end
  style CTRL fill:#f6f9ff,stroke:#7899ca,color:#163968
  style RT fill:#e5efff,stroke:#3971c6,color:#163968
  style Q fill:#fff,stroke:#3971c6,color:#163968
  style W fill:#fff,stroke:#3971c6,color:#163968
  style L fill:#fff0d8,stroke:#cf801a,color:#673b00
  style R fill:#326ce5,stroke:#204aab,color:#fff
```

*Figure 10. Worker 下次從 Workqueue 拿到 `default/shop-pool` 時，就會再呼叫一次 CAPA 的 `Reconcile()`。*

所以就算我們什麼指令都沒下，只要下一次 CAPA 成功查到 `desiredSize` 是 5，也順利把它寫回 `MachinePool`，這時候再回去查 `replicas` 就會看到 5 了！

## 5. Conclusion

EKS 負責維運 Control Plane 和 Managed Node Group，跑在 Management Cluster 裡的 CAPA 則會透過 AWS API，它們透過持續比對我們在 Kubernetes 裡定義的規格和 AWS 上的實際狀態，在需要時請 EKS 調整資源。

正也因為有這層 Reconciliation，我們就可以像平常用 `kubectl` 管理 Deployment 一樣，管理 AWS 上的 EKS Cluster 和 Node Group!

## 6. References

- [Kubernetes API Concepts](https://kubernetes.io/docs/reference/using-api/api-concepts/) 和 [client-go 的 Shared Informer](https://pkg.go.dev/k8s.io/client-go/tools/cache#SharedInformer)
- [CAPA 的 AWSManagedMachinePool Controller](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/exp/controllers/awsmanagedmachinepool_controller.go) 和 [Nodegroup Service](https://github.com/kubernetes-sigs/cluster-api-provider-aws/blob/v2.13.1/pkg/cloud/services/eks/nodegroup.go)
- [AWS SDK for Go v2 – EKS Waiter](https://github.com/aws/aws-sdk-go-v2/blob/service/eks/v1.64.0/service/eks/api_op_DescribeNodegroup.go) 和 [Amazon EKS Managed Node Groups](https://docs.aws.amazon.com/eks/latest/userguide/managed-node-groups.html)
- [Amazon EKS 的 NodegroupScalingConfig](https://docs.aws.amazon.com/eks/latest/APIReference/API_NodegroupScalingConfig.html) 和 [controller-runtime 的 Reconciler](https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/reconcile#Reconciler)
