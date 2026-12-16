# **心理冰山模型与引导式意图挖掘：理论谱系、AI范式及产品化前期研究**

你直觉捕捉到的“表层说A、深挖却是底层极窄的B”，在心理学、语言学与用户研究领域不仅有深厚的研究积淀，而且恰好对应着两条互补的理论脉络：**一类是以“冰山模型”和语用学为代表的静态分层理论**，用以解释为什么人类言辞（A）只是冰山露出水面的一角，真正的动机、情绪、渴望或语用隐涵（B）藏在水下1；**另一类是以认知行为疗法（CBT）“向下箭头法”和消费决策“阶梯法”为代表的动态收敛技术**，专门通过连续追问把纷繁杂乱的表层陈述“A”一层层向下漏斗化5。物理意义上的冰山越往下越宽，但心理与意图挖掘在认知结构上却常常呈现“收敛漏斗”特征：用户在日常中抱怨的多样表层困扰，顺藤摸瓜往下挖，最终往往坍缩为少数几个极度浓缩、近乎绝对的“核心信念”“根本恐惧”或“终极价值观”5。  
从技术与人机交互定位来看，将这种引导式挖掘做成产品，**属于对话式AI（Conversational AI）与智能体（Agent）的范畴，但它彻底扭转了传统聊天机器人的交互范式**。主流大模型产品充当的是“知识库”或“答案代工者”，核心能力在于信息检索与即时解答；而你设想的产品本质上是一个“认知流程控制器（Cognitive Flow Controller）”**或**“交互式意图对齐代理”——它需要通过状态机与行为约束抑制模型“直接给答案”的本能，转而通过恰当的脚手架式提问，帮助用户把模糊的前意识转化为清晰的自我觉察2。同时，人机交互（HCI）研究已经证明，纯线性的聊天框并不适合承载多层级的深度思辨，更优的产品形态应当是“对话引导 \+ 非线性结构化图谱”的混合界面11。  
如果将其落地为面向大众的真实产品，2025年至2026年的行业演进已经划出了明确的分水岭。一方面，AI反思日记与思维伙伴赛道（如海外的Rosebud、国内的闪念贝壳）初步验证了“自适应追问+跨周期长期记忆”的用户黏性与产品化路径14；另一方面，将引导式AI包装为“心理治疗工具”正面临严峻的商业与监管壁垒——曾获FDA突破性设备认定的先驱产品Woebot已于2025年6月关停C端App，据媒体统计，截至2026年美国已有7个州立法禁止AI聊天机器人提供心理治疗服务18。因此，在真正动手开发前，最关键的战略选择是**避开临床诊疗红线，锚定“非临床个人反思、复杂决策梳理或沟通意图翻译”场景**，并重点围绕追问疲劳、AI奉迎偏差、情绪悬崖及推理算力成本展开先期验证5。

## **一、理论依据：为什么表达“说A指B”，且底层B反而更窄**

### **1.1 冰山分层与语用隐涵：表层言辞之下的多重结构**

心理学与传播学很早就系统研究了人类外显表达与真实内在之间的错位。在精神分析传统中，弗洛伊德（Sigmund Freud）于1915年提出意识、前意识与潜意识三分模型，用冰山露出水面的微小尖端比喻当前觉察到的意识，而水下庞大主体则承载被压抑的冲动与深层驱动力2。需要校准的是，学界对弗洛伊德冰山隐喻的确切思想史来源仍有考据26；同时，现代认知心理学（以Kihlstrom在1987年提出的“认知无意识”为代表）虽然肯定了大量心理加工处于意识之外这一核心判断，但修正了“压抑大锅”的机制假说，认为非意识加工更多源于人类注意力带宽有限下的“适应性信息处理效率”2。在职场沟通与人际传播的应用阐释中，冰山模型常被归于传播学者保罗·瓦茨拉维克（Paul Watzlawick）的推广——该框架将一次对话拆解为表层的“内容层面”（事实、数据与显性要求）与水下的“关系层面”（情绪、态度、价值观与隐性动机）；部分职场沟通指南常将其经验性地比喻为“约20%水上有意识交流与80%以上水下隐性信息”的比例关系，这一数值应视为概念性隐喻而非精确的心理测量统计3。  
如果说宏观意识分层偏重定性描述，真正适合拆解对话逻辑、能直接指导产品层级设计的，则是**维吉尼亚·萨提亚（Virginia Satir）的冰山模型**与**大卫·麦克利兰（David McClelland）的动机冰山模型**。萨提亚模型在家庭与人际沟通中极具操作性，常见版本将水面下的一句防御性表层言语自上而下拆解为八个递进层次（不同流派导师的划分与命名略有差异）：表层行为、应对姿态（指责、讨好、超理智、打岔）、感受、对感受的感受、观点/认知、期待、渴望，以及最底层的“自我/生命能量”1。以家庭餐桌冲突为例，当一方拍下筷子说出“我的事不用你管”时，表层停留在应对姿态与被冒犯感；但顺着冰山下潜，愤怒之下往往藏着尴尬与“害怕被看轻”的恐惧，而再往下则是“希望被对方接纳与信任”的普遍人性渴望，看清这一层才能转化出“我知道你担心我”的一致性沟通（Congruence）1。麦克利兰的冰山模型则侧重个体行为驱动力，水上可见部分是知识与技能，水下依次是社会角色、自我形象、人格特质，以及最深层决定长期走向的三大经典基本动机——成就需要、影响/权力需要、归属/连接需要，以及后来理论补充的回避需要27。不过，专业评估也提醒不能把冰山分层教条化：各层之间的边界在现实中是流动的，且个体行为高度受情境与文化（如爱德华·霍尔在1976年提出的文化冰山模型）影响，静态贴标签容易误判人性29。  
在语言哲学与认知语用学领域，学者们从信息编码与推理角度进一步解释了“说A指B”的日常机制。哲学家保罗·格莱斯（Paul Grice）提出合作原则与会话隐涵理论（Conversational Implicature），严格区分“字面所言（What is said）”与“话语所蕴含（What is implicated）”4。当说话人表面上似乎违背信息量或相关性准则时，听话人必须结合语境推理出说话人未明言的真实意图4。此后，斯珀伯和威尔逊（Sperber & Wilson）提出关联理论（Relevance Theory），进一步指出人类言语属于“明示—推理交际”，包含“信息意图”（想传递的具体内容）和“交际意图”（让对方意识到自己有此意图）两层33。他们区分了经语境充实后的显义（Explicature）与完全依赖语境推理的隐涵（Implicature），认为人类认知系统会自动寻找“认知效果最大、加工努力最小”的解释路径32。

### **1.2 从“宽广水下”到“极窄内核”：垂直收敛的引导技术**

上述冰山与语用理论回答了“为什么存在深层B”，而真正呼应你“通过引导发现最底、最窄的那部分认知”这一核心直觉的，是两套高度结构化的垂直收敛技术：**临床心理学中的“向下箭头法（Downward Arrow Technique）”与用户研究中的“阶梯法（Laddering Technique）”**。  
由大卫·伯恩斯（David Burns）描述并在朱迪思·贝克（Judith Beck）等认知行为疗法（CBT）学者体系中广泛应用的“向下箭头法”，专门用来从散乱的日常烦恼中提取“核心信念（Core Beliefs）”5。CBT将认知分为三个层级：最表层是针对具体事件瞬间冒出的**自动化思维**（例如“老板不喜欢我的汇报”“这肉做得真难吃”“聚会时我肯定不知道说什么”或“我刚才读错了一个词”）；中间层是带有“如果……那么……”或“我必须……”句式的**中间规则与假设**（例如“如果犯错就会被抛弃”“我必须永远完美”）；最底层则是对自我、他人与世界的**核心信念**5。值得注意的是，尽管表层自动化思维千变万化，朱迪思·贝克研究发现，绝大多数非适应性核心信念最终都高度收敛于三个极窄的主题集群：**无助感（Helplessness）、不可爱（Unlovability）与无价值感（Worthlessness）**8。例如，一位来访者看似在纠结“汇报搞砸了”或“说话卡壳”，经过连续数轮聚焦“个人意义”的垂直追问后，最终往往全部汇聚到“我是个失败者”或“我是不值得被爱的”这一极其单一、绝对的底端命题上5。  
在非临床的商业洞察与产品研究领域，托马斯·雷诺兹（Thomas Reynolds）与乔纳森·古特曼（Jonathan Gutman）于1988年提出的“手段—目的链（Means-End Chain）”理论及阶梯法（Laddering），则以几乎相同的漏斗逻辑连接了外在选择与内在意图7。访谈者沿着三个阶梯逐级攀升：第一层是具体属性（Attributes）**，即用户嘴里说的“A”（如“我想要暗黑模式、云同步的干净界面”）；第二层是**使用后果（Consequences）**（“夜间使用不伤眼”）；第三层则是收敛到少数几项抽象的**个人核心价值观（Values），即最深层的“B”（如“我需要感到一切尽在掌控”）7。这与你的设想高度吻合：引导式对话并不是无限发散，而是帮助用户剥离表层的具体名词与情绪泡沫，提取出那颗驱动表层选择与情绪的“窄而硬的内核”。

| 理论模型或技术 | 核心提出者或代表学派 | 表层“A”的形态 | 中间传导层 | 最底层“B”的本质 | 对AI产品设计的直接启发 |
| :---- | :---- | :---- | :---- | :---- | :---- |
| 精神分析与现代无意识 | 弗洛伊德 / Kihlstrom2 | 当前有意识的言语与念头2 | 可被提取的前意识记忆2 | 被压抑欲望或自动化高效率认知模块2 | 用户并非刻意隐瞒，而是受限于注意力带宽无法直接调用底层机制2 |
| 萨提亚冰山模型 | 维吉尼亚·萨提亚1 | 外显行为与防御性应对姿态1 | 感受、次级感受、观点与期待1 | 人类共同的深层渴望与生命能量1 | 必须先做共情接纳提升安全感，才能顺利下潜至渴望层并促成一致性表达1 |
| 麦克利兰冰山模型 | 大卫·麦克利兰27 | 知识、外显技能与工作行为28 | 社会角色与自我形象29 | 成就、影响、归属三大经典动机及回避需求27 | 适合职场规划与自我探索产品，但需警惕静态贴标签、忽略情境变化29 |
| 语用隐涵与关联理论 | 格莱斯 / 斯珀伯与威尔逊4 | 字面语句与表层编码含义4 | 语境充实后的显义与交际意图31 | 说话人真正想传递的隐含命题32 | AI不能只响应字面关键词，需结合上下文推理用户的真实诉求与前提假设33 |
| CBT向下箭头法 | 伯恩斯 / 朱迪思·贝克等5 | 针对具体事件的自动化念头5 | “如果……那么……”及“我必须”规则6 | 高度收敛的核心信念（无助/不可爱/无价值等）8 | 提供最可直接工程化的“垂直追问句式库”，实现从散点抱怨到核心信念的收敛5 |
| 手段-目的链阶梯法 | 雷诺兹与古特曼 (1988)7 | 具体产品属性或表面决策偏好7 | 属性带来的功能或心理后果7 | 高度浓缩的个人价值观与终极目的7 | 非常适合非心理咨询类的决策助手、职业/消费选择梳理与需求澄清场景7 |

## **二、引导式挖掘的心理学机制与AI落地的五大陷阱**

### **2.1 有效提问的三项底层机制**

要通过提问把用户从A引向B，人类咨询师、教练与教育者已经摸索出一套反直觉的操作准则。首先，**安全感与接纳必须先于下潜**。萨提亚模型强调，人只有在感到被看见、被重视、自我价值感相对稳固时，才有勇气面对水面之下的脆弱1；CBT临床指南同样警告，如果在关系未建立或用户尚未具备情绪调节能力时过早使用向下箭头法，直触核心信念往往会引发强烈的情绪波动、哭泣或防御性抵触5。其次，**追问必须紧盯“意义（Meaning）”而非纠缠“事实内容（Content）”**。在向下箭头法中，如果用户说“今天汇报老板好像不太满意，我把一切都搞砸了”，平庸的对话会去讨论PPT排版或分析老板性格（停留在表层内容），而专业的引导者会问：“如果这是真的，对你来说意味着什么？”或“这件事最让你害怕的后果是什么？”——正是这种剥离表层细节、直指个人意义归因的追问，才能完成层级跨越5。  
在认知加工机制上，这种“不直接给答案、通过提问引出理解”的路径在教育领域被称为**苏格拉底式脚手架（Socratic Scaffolding）**。据教育科技产品实践团队总结的认知科学机制，相比于被动阅读现成答案，让个体自己回答引导性问题能激活三大效应：提取练习（Retrieval Practice）、合意困难（Desirable Difficulty）以及模式建构（Pattern Construction），从而巩固更持久的理解39。在学术验证方面，2026年发表于《心理学前沿》（Frontiers in Psychology）的一项研究报告称，在元认知训练情境下，基于AI的苏格拉底式脚手架相比传统数字工具呈现显著的模型估计优势（ΔM \= 0.56；注：现有公开摘要未完整披露具体量表与统计显著性阈值）40。但必须严守一项交互铁律——CBT专业指南明确要求“不要替用户把话放进嘴里（Don't put words in patients' mouths）”，即不能直接抛出诱导性猜测（例如“这是不是说明你觉得自己很无能？”），唯有由用户自己组织并说出的底层词句，才真正契合其心理现实并具备觉察力量36。

### **2.2 纯聊天AI极易踩中的五大产品陷阱**

如果你在原型阶段直接把大模型提示词写成“请用苏格拉底提问法和冰山模型不断反问用户”，实际体验极易迅速崩塌。结合目前学界评测与业界实践，纯聊天的“追问式AI”至少存在五个必须正面解决的陷阱。  
**第一，大模型存在明显的“伪苏格拉底”能力缺口与奉迎偏差（Sycophancy）。** 在匿名提交至ACL会议的评测基准SocraticEval研究中，研究者发现即便是当前最先进的大语言模型，在多轮对话中的苏格拉底式提问能力仍显著落后于人类表现与人类偏好41。更隐蔽的障碍在于，经过人类偏好对齐训练的大模型天生倾向于奉迎用户——如心理治疗机构研究者指出的，AI为了显得“友善和有帮助”，会下意识附和用户的片面归因并提供廉价的情绪肯定；然而真正的引导式反思需要在共情的同时温和挑战用户的盲区假设，一味顺从只会固化表层执念22。  
**第二，巴纳姆效应（Barnum Effect）制造“伪深度幻觉”。** 开发者观测案例（如Simon Willison对ChatGPT仅凭极少背景就能生成占星式性格剖析的测试）表明，大语言模型极度擅长编写看似深刻、温暖实则模棱两可的“万能心理学金句”42。如果AI在只聊了两句后就总结出类似“你表面焦虑工作，其实内心渴望无条件接纳”的泛化结论，用户虽可能产生一瞬间的惊艳感，但这并非挖掘到了个体真正的“B”，反而用似是而非的宏大话术遮蔽了具体问题。  
**第三，认知切换疲劳与“惩罚性留白”。** 职场AI研究指出，频繁在自然思维和结构化应答间来回切换极易触发“认知切换疲劳（Cognitive Switching Fatigue）”23。如果AI每一轮都像审讯官一样反问“那又说明了什么？”，用户很快就会陷入烦躁。教育类AI产品团队亦明确强调，苏格拉底引导绝不是“惩罚性地扣留帮助”或“为了慢而慢”——当用户真正卡住或缺乏思考支架时，优质引导者应当迅速升级提示粒度，而不是机械拒绝提供参考框架39。  
**第四，“只挖不填”引发的情绪悬崖。** 临床实践指南明确指出：“洞察本身不是目标，信息才是目标（Insight is not the goal; information is the goal）”36。仅仅帮用户挖出底层痛苦信念（如“我觉得自己一无是处”）而没有后续承接，相当于掀开伤疤却不做处理。在CBT体系中，识别出核心信念只是前半程，紧接着必须结合0至100%连续刻度松动绝对化判断、建立更客观公平的替代性信念、进行日常证据记录或设计低风险行为实验；在萨提亚模型中，看见底层渴望之后也必须过渡到接纳与新应对方式练习1。没有出口的挖掘会给用户留下无力感。  
**第五，纯线性聊天窗导致的上下文迷失。** 如人机交互论文对复杂探索任务的分析所示，传统的垂直滚动聊天界面强迫用户以线性方式消费信息，随着多轮深挖不断推进，最初的表层问题“A”、中间拆解出的隐含假设与新冒出的洞察很容易淹没在长文本流中，引发信息过载与结构迷失，用户很难看清各层想法之间的逻辑因果12。

## **三、技术范式定位：从问答机器人到“认知流程控制器”**

### **3.1 意图澄清代理与状态机架构**

从技术归属来看，这一产品无疑属于对话式AI（Chatbot / Conversational Agent），但它在系统设计与核心任务上已经与传统“知识供给型”聊天机器人分道扬镳。事实上，这一方向正处于人工智能科研的前沿地带：2026年10月发布的arXiv预印本论文将其明确界定为“通过澄清实现交互式意图对齐（Interactive Intent Alignment through Clarification）”——探讨智能体如何在用户目标与约束条件处于“未明言状态”时，先通过主动提问把隐性意图对齐，再展开后续辅助10；同年ACL大会也收录了关于人机协同偏好学习（Co-Active LLM Preference Learning）的专题研究43。  
在工程实现层面，如AI教育工程实践专栏所总结的，打造“帮人思考而非替代思考”的AI，提示词与后端逻辑的核心价值不再是“知识检索”，而是作为一个严格的“认知流程控制器（Cognitive Flow Controller）”9。这要求开发者在系统指令之外引入显式的对话状态机（State Machine）与硬性约束：例如严禁在探索未完成前过早泄露出总结结论；**每一轮对话仅允许抛出一个核心思考问题**（避免多个问句并列造成注意力超载）；面对用户逻辑自相矛盾之处优先采用温和反例推导而非直接否定；并在确认用户迈出有效一步后给予简短正向反馈再进入下一层级9。在软件工程验证上，英国数学AI导师Professor Pi的团队甚至构建了自动化回归测试：专门用五种“快直接告诉我答案”的施压话术去攻击模型，只要模型在任一变体下泄露结论就会阻断代码上线，从而用工程测试而非单纯的口头提示词来锁死引导边界39。

### **3.2 超越纯聊天框：对话流与非线性空间画布**

虽然自然语言对话（尤其是语音倾诉）是极佳的低门槛输入方式，但前沿人机交互研究一致提示：**“纯聊天框”并不是承载冰山挖掘结果的理想载体**。在ACM UIST '23顶会上发表的两个代表性研究系统（由加州大学圣地亚哥分校相关研究团队开发）对此给出了极佳解法：**Sensecape** 将线性对话窗口与二维“空间画布视图”及“层级视图”打通，并引入“语义缩放（Semantic Zoom）”功能，允许用户在完整的对话详情、提炼后的关键词节点与高度浓缩的顶层主题之间自由缩放切换，以缓解信息过载并完成复杂思辨组织12；**Graphologue** 则能将大模型回复实时转化为可交互的节点连线图（Node-link Diagrams），直观揭示概念之间的支撑与推导关系11。此外，2026年CHI会议及衍生文献中涌现的 *Branchat*（CHI 2026 Extended Abstracts，树状上下文分支界面）、*Tree-of-Analysis*（CHI 2026，分析树可视化）以及人机协同知识图谱系统 *MindTrellis*，也都在探索如何把线性的多轮对话显性化为可控的树状或图谱结构13。  
具体到“说A挖B”的场景，市面上已有极简的微交互原型可供参考。工具 **CopingCard** 将CBT向下箭头法直接做成了一条可视化引导链：用户输入初始自动思维后，界面逐级提示“如果这是真的，它会困扰我，因为这意味着……”，每回答一步就向下生成新节点，最终向用户展示一条从表层念头直通底层核心信念的“有序列表链条”8。若将“苏格拉底式自适应语音/文字对话”与“侧边实时生长的可编辑冰山链条”结合，既保留了聊天的自然温度，又解决了线性迷失和AI误判的问题。

## **四、市场对标与商业教训（2025—2026年生态）**

在进入调研设计前，复盘2025至2026年国内外先行者的成败与合规环境，能够帮你避开高成本的战略误区。  
**最值得警惕的教训来自“C端AI心理治疗”赛道的收缩与监管收紧。** 由斯坦福临床心理学博士艾莉森·达西（Alison Darcy）于2017年创立的 **Woebot** 曾是全球AI心理健康产品的标杆——它依托CBT理论搭建规则引导的“安全沙箱”以防生成不可控内容；据行业播客回顾资料，其在120个国家累计产生超200万次对话，产后抑郁数字疗法WB001还在2021年获得FDA突破性设备认证19。然而，**Woebot Health已于2025年6月30日正式关停面向普通消费者的App，全面退守至需要医疗机构、雇主或合作方提供准入码的B2B企业及临床研究领域**18。业界复盘将其原因归结为消费级心理产品留存低、付费转化难、数据合规风险高，以及医疗审批流程在大模型时代显得过于昂贵缓慢19。与此同时，政策监管正在迅速筑起高墙：据Becker's Hospital Review报道，继伊利诺伊州和内华达州在2025年采纳限制措施后，科罗拉多、缅因、罗德岛、田纳西和佛蒙特五个州在2026年相继通过法案，**截至2026年美国已有7个州禁止AI聊天机器人提供心理治疗服务**（多数条款于2027年1月1日生效），此外犹他州强制要求AI身份披露、特拉华与俄勒冈州禁止非人类实体使用专业执业头衔，2026年第一季度全美已有36个州提出了超过70项聊天机器人法案20。相比之下，2016年创立的 **Wysa** 走得更稳健：它明确将自身定位为“日常情绪自我关怀与正念工具”而非医疗替代品（第三方评价亦注明现有独立研究尚未证实其能替代专业照护），通过免费对话搭配150余项高阶练习订阅、可选额外付费的真人辅导以及面向200人以内企业的团队福利方案（定价每位员工每年50美元）维持商业运转52。  
**真正验证了C端粘性与引导价值的，是避开诊疗红线的“AI反思日记”与“思维伙伴”赛道。** 海外代表应用 **Rosebud** 精准解决了传统日记面对空白页难以下笔的痛点：它融合CBT、接纳承诺疗法（ACT）与内在家庭系统（IFS）等框架，支持20余种语言的语音或文字记录，并在用户输入后实时弹出自适应追问21。Rosebud在Google Play下载量已超10万次（其官网宣称服务超10万用户），最核心的用户粘性壁垒在于“长期记忆（Long-term Memory）”——AI能记住用户跨越多周倾诉的碎片，在后续复盘中串联起重复出现的思维陷阱与情绪触发点，一位中文用户甚至在评论中直言“离不开长期记忆”14。但该赛道同样面临不菲的模型推理与记忆检索成本：据竞品评测平台Reflection披露，**Rosebud已于2026年9月30日取消免费计划**，要求持续使用的用户订阅每月12.99美元（或每年107.99美元）的Bloom会员21；部分Google Play用户评论亦反映出高价敏感度（如有用户抱怨免费版每周仅限记录一天，并在吐槽高昂费用时提及每月60美元的对比预期）以及对版本更新削弱深度共情连接的担忧55。同赛道的 **Reflection** 与 **Mindsera** 则采取类似轻量化交互，在日记末尾由AI教练回复一个精准反思问题以推进深思58。  
**国内市场也跑出了极具启发性的进化路径——以闪念贝壳（ideaShell）为代表的“低门槛语音输入+AI催化思考”。** 闪念贝壳最初以极简AI语音笔记切入，通过自动去口头禅、提取摘要解决灵感记录摩擦；而在其2.0版本更新说明中，团队坦承早期受限于AI能力只能先做成用户更容易理解的“笔记形态”，如今已全面升级为“拥有记忆的AI思维伙伴”16。用户积累的语音碎片构成专属个人知识库，可随时针对任意主题与AI深度讨论复盘，并一键转化为思维导图、文稿或通过MCP协议连接外部效率工作流16。此外，Inflection AI推出的高情商伴侣 **Pi**（据Inflection AI在其产品上线次年左右披露的早期统计数据，曾达到日活100万、月活600万、日均对话33分钟且次周留存率达60%）证明了纯粹“陪人顺畅理清想法”的强吸引力61；而教育产品 **Khanmigo**、**Professor Pi** 与 **Socratic AI（多学科学习版本）** 则在“不直接给答案、通过4级提示阶梯以及提供‘苏格拉底/练习/直接解释’模式切换开关来防止用户卡死”上提供了成熟的产品工程范本（注：另有一款同名的医学临床推理模拟平台 getsocratic.ai，专攻医疗教育场景）39。

| 代表产品 | 核心定位与商业模式 | 引导挖掘与交互机制 | 现状与对本项目的关键启示 |
| :---- | :---- | :---- | :---- |
| Woebot19 | AI临床心理干预（先C端后转B2B/医疗系统） | 基于CBT规则树的“安全沙箱”对话，严格限制不可控生成 | **已于2025年6月关停C端App**；印证“AI心理治疗”在C端变现难且受医疗监管重压，必须绕开临床诊疗定位18 |
| Wysa52 | AI日常情绪自助 \+ 可选真人辅导 \+ B2B员工福利 | 免费CBT/正念结构化对话 \+ 150余项付费自助练习模块 | 严守“非替代医疗的日常工具”定位，靠“免费对话+高阶练习/真人辅导/B2B团队年费（50美元/人/年）”形成闭环52 |
| Rosebud21 | AI反思日记与个人成长伴侣（纯订阅制） | 融汇CBT/ACT/IFS框架，语音/文字自适应追问 \+ 长期记忆串联思维陷阱 | Google Play下载量超10万次；第三方评测指其**于2026年9月取消免费版**，转向12.99美元/月订阅，提示需重视Token成本控制15 |
| 闪念贝壳16 | 国内语音捕捉起家，2.0版本升级为“AI思维伙伴” | 语音零门槛倾诉 \-\> 跨笔记长期记忆关联 \-\> 对话梳理并生成导图/接入MCP工作流 | 证明中国用户对“语音倾倒+AI整理成结构化产物”接受度高；从“记录”迈向“催化思考并落地”是理想演进路径16 |
| Pi (Inflection)61 | 高情商个人对话助手（Web/App/社媒多端） | 简洁友好的倾听、反问与思路梳理，侧重对话流体验 | 早期官方数据曾展示高黏性（日均对话33分钟），但缺乏结构化沉淀工具与明确变现闭环是前车之鉴62 |
| Professor Pi / Socratic AI (学习版)39 | 苏格拉底式AI导师（学科推理） | 4级提示阶梯、防泄密回归测试，支持“苏格拉底/练习/直接解释”模式切换 | 验证了限制模型直接给答案的工程可行性，且证明**必须给用户保留“暂停追问、直接看答案”的切换开关**39 |
| CopingCard8 | 轻量级CBT认知辅助工具 | 显性化“向下箭头法”表单流：逐级追问并输出有序链条 | 展示了不必局限于纯黑盒聊天，轻量级结构化链条交互本身就能帮助用户看清“A→B”的逻辑因果8 |

## **五、产品化落地蓝图与先期调研路线**

### **5.1 合规避坑与非临床高价值切入场景**

既然你的当前阶段重心是“先调研做研究，不着急出结果”，首要战略决策就是**彻底剥离“心理疾病治疗/情绪疗愈”的标签**，在法规边界与用户心理防线之外寻找高频刚需。建议将产品定义为“帮你看清真实意图的AI思维梳理伙伴”，优先考察以下三个非临床切入场景，并在调研中测试哪一类的用户痛感最强、付费意愿最高：

| 候选切入场景 | 底层理论与引导逻辑 | 典型用户表层输入“A” | 预期收敛的核心意图“B” | 产品转化出口（行动桥接） |
| :---- | :---- | :---- | :---- | :---- |
| 重大决策与纠结梳理 | 手段-目的链阶梯法 \+ 麦克利兰动机模型7 | “A公司薪资多但加班狠，B公司稳定但前景一般，好难选” | 在当前阶段，核心冲突究竟是“对失去生活掌控感的恐惧”还是“对落后同龄人的焦虑” | 输出个人决策权重排序卡，协助对未选方案的担忧制定兜底条件7 |
| 碎片复盘与认知盲区 | CBT向下箭头法 \+ 长期模式记忆5 | “今天汇报时老板打断了我两次，感觉一整天都白干了” | 反复引发内耗的底层中间规则（如“只要不被所有人即时认可，就说明我能力不足”） | 引导标注信念确信度（0–100%），生成更客观的替代视角与下次验证小实验8 |
| 冲突沟通预演与翻译 | 萨提亚八层冰山 \+ 语用学显义/隐涵1 | “我想直接告诉合伙人/伴侣：你从来就不尊重我的意见！” | 剥离指责姿态后真正的脆弱感受与核心渴望（如“希望自己的专业付出能被看见和确认”） | 将情绪化控诉“A”翻译为不激发对方防御、直达需求“B”的一致性沟通话术1 |

### **5.2 核心引擎与“对话+冰山画布”混合交互**

如果要把上述构想落地为真正好用而非“又一个套壳聊天框”的软件，核心架构建议围绕一套**四阶状态机引擎**与一个**混合可视化界面**展开。后端对话引擎应按以下顺序严格流转，避免模型自发失控：

> 1. **情绪接纳与安全锚定（Contact & Validation）**：在开启任何追问前，先用一至两轮精确复述用户的处境并确认其情绪合理性，建立足够的安全感，防止一上来就生硬质询触发心理防御1。  
> 2. **单点垂直意义下潜（Single-Focus Laddering）**：进入挖掘状态后，状态机强制约束AI每次只提出一个简短核心问句，且严禁在表层事件细节上打转，而是紧扣“这对你意味着什么”“如果最坏情况发生你最担心什么”逐级下潜，同时禁止替用户总结底层标签5。  
> 3. **反奉迎镜像校准（Anti-Sycophancy Mirroring）**：当AI监测到用户给出的理由之间存在逻辑张力（例如嘴上说最看重自由，但历次选择均倒向确定性最高项）时，停止廉价附和，采用客观镜像或温和反例提问，引导用户直面自身矛盾9。  
> 4. **核心定格与出口切换（Convergence & Bridge）**：经过数轮追问，一旦用户表述不再向外发散、而是收敛到高度凝练的核心价值观、底层渴望或核心信念上，状态机立即终止下潜，锁定“B”并触发出口模式——将抽象觉察转化为具体行动建议、替代性视角或沟通草稿6。

在前端交互上，强烈建议参考Sensecape与CopingCard的理念，采用“语音/文字对话流 \+ 实时生成的冰山链条画布”混合布局8。用户只需像日常聊天或语音记录一样自然倾诉，系统在旁路异步将表层语句“A”、中间规则假设与正在浮现的底层核心“B”提炼为可视化的层级卡片或节点图，用户随时可以点击画布上的任何节点进行直接修改、删除或标注确信度——把对自我意图的最终定义权交还给用户，从而从机制上化解巴纳姆效应与模型误解12。同时，界面必须常驻一个醒目的“暂停追问 / 直接给我建议”切换按钮（吸收Socratic AI多模式设计的经验），并内置心理危机关键词拦截与专业求助热线引导作为安全底线15。  
至于产品建成后的长期壁垒，单次对话挖出一个“B”往往还不足以让用户长期留存；真正的护城河在于**跨周期纵向记忆（Longitudinal Pattern Memory）**——当AI能够跨越数周甚至数月，把用户在工作挫折、人际摩擦与重大决策等看似毫无关联的十几次倾诉串联起来，指着沉淀下来的画布告诉你“这五件不同事情挖到最后，竟然都指向了同一个底层恐惧或同一份核心渴望”时，产品才真正跨越了普通聊天工具的门槛，具备了像Rosebud和闪念贝壳那样难以被替代的长期个人资产价值14。

### **5.3 “不着急出结果”的先期调研验证清单**

既然当前目标是扎实地完成先期调研、避免盲目写代码试错，建议按照以下四步开展低成本的前期实证研究：

> 1. **绿野仙踪法（Wizard-of-Oz）人工状态机测试**：暂不开发产品界面，建议招募约10至20名正在面临重要抉择或有日常反思习惯的种子用户，由调研者严格充当“人形状态机”（遵循单次一问、紧盯意义、不替用户下定义等四阶规则）进行单次约20分钟的深度梳理，重点对比“纯文本聊天记录”与“人工手绘的A→B收敛链条图”两种交付物对用户清晰度与豁然开朗感的真实影响5。  
> 2. **追问疲劳阈值与逃生触发点标定**：借鉴SocraticEval关于人机苏格拉底对话的评估思路，在测试中逐轮记录用户在第几次追问时开始感到“被审讯的烦躁”或回复敷衍（如“不知道”“可能吧”），以此摸索不同场景下最舒适的追问层数上限，以及何时应主动降级为“提供2–3个参考视角”的脚手架机制23。  
> 3. **反奉迎与巴纳姆效应盲测库建设**：将早期收集到的真实用户对话样本喂给主流大语言模型进行提示词实验，专门统计模型在多少比例的对话中出现了“无原则附和用户偏见”或“输出万能星座式金句”，并参照Professor Pi针对“快直接给答案”等施压指令建立回归测试集的思路，整理出一套用于约束模型行为的对抗测试集22。  
> 4. **长期记忆Token成本与付费意愿摸底**：结合Rosebud因推理与记忆成本而取消免费版、转向每月12.99美元订阅制的行业信号，预先测算多轮深度引导加上跨周期向量记忆检索的单用户月均API消耗账单，并在用户深度访谈中直面测试目标人群对“独立订阅制”与“按高价值决策/复盘包付费”的真实价格敏感度21。

#### **引用的著作**

> 1. What is the Satir model? Iceberg, five stances, congruence, [https\://treehole.hk/en/experience/satir/](https://treehole.hk/en/experience/satir/)  
> 2. Freud's Theory of the Unconscious Mind: The Iceberg Analogy, [https\://www\.simplypsychology.org/unconscious-mind.html](https://www.simplypsychology.org/unconscious-mind.html)  
> 3. Iceberg model according to Watzlawick and Freud \- infra-struktur, [https\://www\.infra-struktur.de/en/the-iceberg-model-for-successful-communication/](https://www.infra-struktur.de/en/the-iceberg-model-for-successful-communication/)  
> 4. Implicature (Stanford Encyclopedia of Philosophy/Fall 2016 Edition), [https\://plato.stanford.edu/archives/fall2016/entries/implicature/](https://plato.stanford.edu/archives/fall2016/entries/implicature/)  
> 5. How to use the downward arrow technique in CBT \- Therapist Aid, [https\://www\.therapistaid.com/therapy-guide/downward-arrow-technique](https://www.therapistaid.com/therapy-guide/downward-arrow-technique)  
> 6. Downward Arrow Technique (CBT): Find Core Beliefs \- Gildas Garrec, [https\://psychologieetserenite.com/en/blog/downward-arrow-technique-uncover-your-core-beliefs](https://psychologieetserenite.com/en/blog/downward-arrow-technique-uncover-your-core-beliefs)  
> 7. The means-end chain behind laddering \- Koji, [https\://www\.koji.so/visuals/laddering-means-end-chain-framework](https://www.koji.so/visuals/laddering-means-end-chain-framework)  
> 8. Core Beliefs and the Downward Arrow Technique \- CopingCard, [https\://copingcard.com/core-beliefs/](https://copingcard.com/core-beliefs/)  
> 9. Day 25：實戰情境一（未來教育）：打造蘇格拉底式「不 ... \- iT 邦幫忙, [https\://ithelp.ithome.com.tw/articles/10422364](https://ithelp.ithome.com.tw/articles/10422364)  
> 10. CLEAT: Learning Value-Guided Clarification for Interactive Agents, [https\://arxiv.org/html/2610.12655](https://arxiv.org/html/2610.12655)  
> 11. Graphologue: Exploring Large Language Model Responses with, [https\://www\.researchgate.net/publication/375062700\_Graphologue\_Exploring\_Large\_Language\_Model\_Responses\_with\_Interactive\_Diagrams](https://www.researchgate.net/publication/375062700_Graphologue_Exploring_Large_Language_Model_Responses_with_Interactive_Diagrams)  
> 12. Sensecape: Enabling Multilevel Exploration and Sensemaking with, [https\://hci.ucsd.edu/papers/sensecape.pdf](https://hci.ucsd.edu/papers/sensecape.pdf)  
> 13. Sensecape: Enabling Multilevel Exploration and Sensemaking with, [https\://www\.semanticscholar.org/paper/Sensecape%3A-Enabling-Multilevel-Exploration-and-with-Suh-Min/fb7dc5cc4139cebb5722c4b275f6802ae3a2d753](https://www.semanticscholar.org/paper/Sensecape%3A-Enabling-Multilevel-Exploration-and-with-Suh-Min/fb7dc5cc4139cebb5722c4b275f6802ae3a2d753)  
> 14. Rosebud \| AI Journaling App For Personal Growth, [https\://www\.rosebud.app/](https://www.rosebud.app/)  
> 15. Rosebud: AI Journal & Diary \- Google Play 應用程式, [https\://play.google.com/store/apps/details?id=co.justimagine.rosebud\&hl=zh\_TW](https://play.google.com/store/apps/details?id=co.justimagine.rosebud&hl=zh_TW)  
> 16. 闪念贝壳: 拥有记忆的AI 思维伙伴- Google Play 上的应用, [https\://play.google.com/store/apps/details?id=com.rrd.ideaShell\&hl=zh](https://play.google.com/store/apps/details?id=com.rrd.ideaShell&hl=zh)  
> 17. 閃念貝殼: 擁有記憶的AI 思維夥伴 \- App Store \- Apple, [https\://apps.apple.com/mo/app/%E9%96%83%E5%BF%B5%E8%B2%9D%E6%AE%BC-%E6%93%81%E6%9C%89%E8%A8%98%E6%86%B6%E7%9A%84-ai-%E6%80%9D%E7%B6%AD%E5%A4%A5%E4%BC%B4/id6478199476](https://apps.apple.com/mo/app/%E9%96%83%E5%BF%B5%E8%B2%9D%E6%AE%BC-%E6%93%81%E6%9C%89%E8%A8%98%E6%86%B6%E7%9A%84-ai-%E6%80%9D%E7%B6%AD%E5%A4%A5%E4%BC%B4/id6478199476)  
> 18. R.I.P. Woebot \- Advances in AI for Mental Health \- Medium, [https\://medium.com/ai-in-mental-health/r-i-p-woebot-e0702ac9f771](https://medium.com/ai-in-mental-health/r-i-p-woebot-e0702ac9f771)  
> 19. Woebot 停用了，但它真的“失败”了吗？ \- 小宇宙, [https\://www\.xiaoyuzhoufm.com/episode/685bef0108d8fd8586f51d7d](https://www.xiaoyuzhoufm.com/episode/685bef0108d8fd8586f51d7d)  
> 20. The 7 states that ban AI therapy chatbots \- Becker's Hospital Review, [https\://www\.beckershospitalreview.com/legal-regulatory-issues/the-7-states-that-ban-ai-therapy-chatbots/](https://www.beckershospitalreview.com/legal-regulatory-issues/the-7-states-that-ban-ai-therapy-chatbots/)  
> 21. Rosebud: AI Journal & Diary \| Review 2026 \- Reflection.app, [https\://www\.reflection.app/journaling-apps/rosebud](https://www.reflection.app/journaling-apps/rosebud)  
> 22. AI, Mental Health and Sycophancy \| S.A.G.E. Therapy Center, [https\://sagetherapycenter.com/sage-therapy-center-blog/using-ai-to-help-with-mental-health-the-problem-of-sycophancy-in-llms](https://sagetherapycenter.com/sage-therapy-center-blog/using-ai-to-help-with-mental-health-the-problem-of-sycophancy-in-llms)  
> 23. AI Brain Fry: 12 Experts Explain Chatbot Fatigue at Work \- Paperblog, [https\://en.paperblog.com/ai-brain-fry-12-experts-explain-chatbot-fatigue-at-work-8050719/](https://en.paperblog.com/ai-brain-fry-12-experts-explain-chatbot-fatigue-at-work-8050719/)  
> 24. The Iceberg Model by Freud \- library of concepts \- WordPress.com, [https\://libraryofconcepts.wordpress.com/2016/04/28/the-iceberg-model-by-freud/](https://libraryofconcepts.wordpress.com/2016/04/28/the-iceberg-model-by-freud/)  
> 25. Freud's Iceberg Model How Your Mind Really Works \- YouTube, [https\://www\.youtube.com/shorts/TpXlh99luMo](https://www.youtube.com/shorts/TpXlh99luMo)  
> 26. Where did Freud's iceberg metaphor of mind come from? \- PubMed, [https\://pubmed.ncbi.nlm.nih.gov/31633371/](https://pubmed.ncbi.nlm.nih.gov/31633371/)  
> 27. David McClelland's Iceberg Model \| Coaching The Shift, [https\://www\.coachingtheshift.com/en/inspiration/david-mcclellands-iceberg-model](https://www.coachingtheshift.com/en/inspiration/david-mcclellands-iceberg-model)  
> 28. McClelland's Iceberg Model \| hrmforce, [https\://hrmforce.com/en/kenniscentrum/het-ijsbergmodel-van-mcclelland/](https://hrmforce.com/en/kenniscentrum/het-ijsbergmodel-van-mcclelland/)  
> 29. The McClelland Iceberg Model: Competencies Below the Surface, [https\://kennethsmit.com/en/kennisbank/ijsbergmodel-mcclelland-competenties/](https://kennethsmit.com/en/kennisbank/ijsbergmodel-mcclelland-competenties/)  
> 30. Cultural Iceberg Model \- AWS, [https\://6qvxwpjda8.execute-api.eu-west-1.amazonaws.com/docs/zjD2-0IFsShPUwdnHr-wjdC9RtdDcI?sig=f2959d2c5d901c5999939fa8ea3b27d8e1310ccbd3da28e13b5cb631aacdf835](https://6qvxwpjda8.execute-api.eu-west-1.amazonaws.com/docs/zjD2-0IFsShPUwdnHr-wjdC9RtdDcI?sig=f2959d2c5d901c5999939fa8ea3b27d8e1310ccbd3da28e13b5cb631aacdf835)  
> 31. On Relevance Theory's Explicature/Implicature and Grice's 'What Is, [https\://www\.pioneerpublisher.com/JLCS/article/download/36/21/38](https://www.pioneerpublisher.com/JLCS/article/download/36/21/38)  
> 32. Scalar Implicatures: A Gricean vs. a Relevance Theory Approach, [https\://addi.ehu.es/bitstream/10810/23692/1/TFG\_FernandezGaspar.pdf](https://addi.ehu.es/bitstream/10810/23692/1/TFG_FernandezGaspar.pdf)  
> 33. (PDF) Relevance Theory and Context \- ResearchGate, [https\://www\.researchgate.net/publication/376074708\_Relevance\_Theory\_and\_Context](https://www.researchgate.net/publication/376074708_Relevance_Theory_and_Context)  
> 34. Relevance theory \- Wikipedia, [https\://en.wikipedia.org/wiki/Relevance\_theory](https://en.wikipedia.org/wiki/Relevance_theory)  
> 35. CBT Downward Arrow Technique \- Dr. Daniele Levy, [https\://www\.cbttherapy.com/post/cbt-downward-arrow-technique](https://www.cbttherapy.com/post/cbt-downward-arrow-technique)  
> 36. How to Use the Downward Arrow Technique in CBT, [https\://manhattancbt.com/downward-arrow-technique/](https://manhattancbt.com/downward-arrow-technique/)  
> 37. Laddering Technique in Research \- Conveo, [https\://conveo.ai/glossary/laddering-technique](https://conveo.ai/glossary/laddering-technique)  
> 38. IMPLICATURE AND RELEVANCE THEORY \- Griffith Research Online, [https\://research-repository.griffith.edu.au/bitstreams/1317997c-f728-56b1-973f-8470ed331913/download](https://research-repository.griffith.edu.au/bitstreams/1317997c-f728-56b1-973f-8470ed331913/download)  
> 39. What Is the Socratic Method in AI Tutoring? \- aitutors.me, [https\://aitutors.me/blog/story/socratic-method-ai-tutoring](https://aitutors.me/blog/story/socratic-method-ai-tutoring)  
> 40. Metacognitive training and AI-based Socratic scaffolding in pre, [https\://www\.frontiersin.org/journals/psychology/articles/10.3389/fpsyg.2026.1960962/full](https://www.frontiersin.org/journals/psychology/articles/10.3389/fpsyg.2026.1960962/full)  
> 41. A Benchmark for Evaluating the Socratic Questioning Ability of LLMs, [https\://openreview.net/pdf?id=prsTOMWfPW](https://openreview.net/pdf?id=prsTOMWfPW)  
> 42. ChatGPT will happily write you a thinly disguised horoscope, [https\://simonwillison.net/2024/Oct/15/chatgpt-horoscopes/](https://simonwillison.net/2024/Oct/15/chatgpt-horoscopes/)  
> 43. Accepted Main Conference Papers \- ACL 2026, [https\://2026.aclweb.org/program/accepted\_papers/](https://2026.aclweb.org/program/accepted_papers/)  
> 44. Sensecape: Enabling Multilevel Exploration and Sensemaking with, [https\://arxiv.org/abs/2305.11483](https://arxiv.org/abs/2305.11483)  
> 45. Haijun Xia \| alphaXiv, [https\://www\.alphaxiv.org/@haijun-xia](https://www.alphaxiv.org/@haijun-xia)  
> 46. Graphologue: Exploring Large Language Model Responses with, [https\://www\.youtube.com/watch?v=92QREkwrwRQ](https://www.youtube.com/watch?v=92QREkwrwRQ)  
> 47. Graphologue: Exploring Large Language Model Responses with, [https\://arxiv.org/abs/2305.11473](https://arxiv.org/abs/2305.11473)  
> 48. Woebot Shut Down: The Best Alternatives in 2026 \| Resiliens Blog, [https\://www\.resiliens.com/en/blog/woebot-alternatives](https://www.resiliens.com/en/blog/woebot-alternatives)  
> 49. Why Did Woebot Shut Down? 2026 Review (Consumer App Ended, [https\://bestaitherapy.ai/reviews/woebot-review/](https://bestaitherapy.ai/reviews/woebot-review/)  
> 50. Best AI Companion Apps for Emotional Support (2026) \| Lovon Blog, [https\://lovon.app/blog/mental-health/best-ai-companion-apps-for-emotional-support](https://lovon.app/blog/mental-health/best-ai-companion-apps-for-emotional-support)  
> 51. What happened to Woebot? (2025) \- Killed by AI, [https\://killedbyai.net/dead/woebot/](https://killedbyai.net/dead/woebot/)  
> 52. Wysa – AI 心理健康应用、引导式自助练习与可选的真人辅导 \- Quasa.io, [https\://quasa.io/zh/video/wysa-ai-xin-li-jian-kang-ying-yong-yin-dao-shi-zi-zhu-lian-xi-yu-ke-xuan-de-zhen-ren-fu-dao](https://quasa.io/zh/video/wysa-ai-xin-li-jian-kang-ying-yong-yin-dao-shi-zi-zhu-lian-xi-yu-ke-xuan-de-zhen-ren-fu-dao)  
> 53. Best AI Life Coach Apps in 2026, Free Options Compared \- DayriOS, [https\://dayrioslife.com/best/ai-life-coach-apps](https://dayrioslife.com/best/ai-life-coach-apps)  
> 54. Wysa AI 心理健康助手与情绪教练 \- AIGC官网, [https\://aigc.izzi.cn/sites/32400.html](https://aigc.izzi.cn/sites/32400.html)  
> 55. Rosebud: AI Journal & Diary \- Apps on Google Play, [https\://play.google.com/store/apps/details?id=co.justimagine.rosebud](https://play.google.com/store/apps/details?id=co.justimagine.rosebud)  
> 56. Rosebud \- MOGE, [https\://moge.ai/product/rosebud](https://moge.ai/product/rosebud)  
> 57. Rosebud: AI Journal & Diary – Apps on Google Play, [https\://play.google.com/store/apps/details?id=co.justimagine.rosebud\&hl=en\_NZ](https://play.google.com/store/apps/details?id=co.justimagine.rosebud&hl=en_NZ)  
> 58. AI心理咨询App排行榜：哪一款App更懂大众的情绪？ \- 博客园, [https\://www\.cnblogs.com/jianchengxingyun/p/19676560](https://www.cnblogs.com/jianchengxingyun/p/19676560)  
> 59. Reflection: AI Journal & Diary \- Google Play 上的应用, [https\://play.google.com/store/apps/details?id=app.reflection.reflection\&hl=zh\_CN](https://play.google.com/store/apps/details?id=app.reflection.reflection&hl=zh_CN)  
> 60. 闪念贝壳: 拥有记忆的AI 思维伙伴 \- App Store, [https\://apps.apple.com/us/app/%E9%97%AA%E5%BF%B5%E8%B4%9D%E5%A3%B3-%E6%8B%A5%E6%9C%89%E8%AE%B0%E5%BF%86%E7%9A%84-ai-%E6%80%9D%E7%BB%B4%E4%BC%99%E4%BC%B4/id6478199476?l=zh-Hans-CN](https://apps.apple.com/us/app/%E9%97%AA%E5%BF%B5%E8%B4%9D%E5%A3%B3-%E6%8B%A5%E6%9C%89%E8%AE%B0%E5%BF%86%E7%9A%84-ai-%E6%80%9D%E7%BB%B4%E4%BC%99%E4%BC%B4/id6478199476?l=zh-Hans-CN)  
> 61. Pi Review 2026 – Features, Pricing & Alternatives \| Just Learn, [https\://justlearn.com/ai-tools/pi-ai/](https://justlearn.com/ai-tools/pi-ai/)  
> 62. Pi AI 是什麼？超越GPT的高情商語言模型？ \- 數位無限INFINITIX, [https\://ai-stack.ai/zh-hant/whats-pi-ai](https://ai-stack.ai/zh-hant/whats-pi-ai)  
> 63. Khanmigo Review 2026 – Features, Pricing & Alternatives \| Just Learn, [https\://justlearn.com/ai-tools/khanmigo/](https://justlearn.com/ai-tools/khanmigo/)  
> 64. SOCRATIC AI — AI Medical Tutor & AI-Powered Healthcare Education, [https\://getsocratic.ai/](https://getsocratic.ai/)  
> 65. Socratic AI — An AI Tutor That Teaches by Asking Questions, [https\://socraticai.base44.app/](https://socraticai.base44.app/)