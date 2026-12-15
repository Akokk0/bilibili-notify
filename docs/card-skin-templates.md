# 用 HTML 和 CSS 制作卡片皮肤

一张卡可以只铺一层纸面，也可以把封面、渐变、头像和标题分层排版。皮肤写出结构和样式，BN 在出图时填入对应来源的数据。模板不会执行 JavaScript。

## 先试一套

[天际线示例](examples/skyline/)包含两张卡。直播卡把徽标和主播信息叠在封面上，作品卡用单层纸面，按配图数量调整列数。在仓库根目录执行下面的命令，或直接把该目录里的六个文件压缩成 ZIP。打开压缩包应当直接看到 `manifest.json`。

```sh
cd docs/examples/skyline
zip -X ../Skyline.zip manifest.json shared.css live.html live.css post.html post.css
```

1. 在「资源库 → 卡片皮肤」导入 ZIP。先预览作品和直播，切换来源、长文和缺少字段的示例。
2. 在「调样式」里点预览中的头像、标题等区域，或在挂点列表中选择。要选中被其他层盖住的区域，用列表更方便。只有当前示例显示的区域会出现在列表里。
3. 打开「内容与源码」手动编辑，或在「AI Chat」里描述想要的效果。两种方式共用同一份草稿和左侧预览。保存后到卡片设置中选用这套皮肤。

内置皮肤可以直接查看、复制源码。要动手修改七种卡片中的任意一种，在编辑器点「创建可编辑副本」。已发布的 v2 皮肤可继续使用。想把旧块布局换成整卡模板，先「复制为新版」，在副本中选择要改的卡种，进入「内容与源码 → 使用整卡模板」。确认后将用示例替换当前卡的布局和样式，保留其他卡种及素材。需要保留原设计时请先复制。

## 晴空放送

[晴空放送](examples/sky-relay/)是覆盖七种卡片的完整示例。它借鉴了 [BA Frontend Style](https://github.com/Tommhy0/ba-frontend-style) 的斜切色块和蓝黄配色，纸飞机、海岸广播塔等插画都写在模板里，无需联网下载。

直播卡将标题和封面左右分栏，缺少封面时显示广播塔。作品卡把图廊放在正文前，视频单独排版。醒目留言是一封航空信，会员提醒是一张带票根的登机牌。作品里的预约、商品和转发各自排版。锐评直接读取点评和分数，词云的尺寸、配色和位置也由模板决定。七张卡共用的纸飞机放在 `partials/sign.html`。

从仓库根目录运行下面的命令，再按上面的步骤导入。

```sh
cd docs/examples/sky-relay
zip -X ../Sky-Relay.zip manifest.json *.css *.html partials/*.html
```

## 编辑源码

在「内容与源码」切换文件。以直播卡为例，`live.html` 控制结构，`live.css` 只影响直播卡，`shared.css` 会影响这套皮肤中所有使用整卡模板的卡片。「共享片段」里的 HTML 也会影响所有引用它的卡片。

打开文件时，编辑器会自动展开压成一行的 HTML 和 CSS，方便阅读。简单的行内内容和简短的单条样式可能仍显示为一行。仅查看不会改动草稿。

要整理刚粘贴的代码，点编辑框上方的「格式化」。它只修改当前文件，可以撤销，点「保存」后才写入皮肤。输入时不会自动重排。

点一下源码确定插入位置，再点字段、列表示例或「插入引用」。如果选中了一段代码，插入的内容会替换选区。首次打开文件时，直接点击字段会把它加到文末。

- 用 Tab 增加缩进，用 Shift + Tab 减少缩进。选中多行可以一起调整。
- 按 Esc 再按 Tab 可以离开编辑区。
- 用 Ctrl + Z 或 ⌘Z 撤销。加上 Shift 可以重做。

## 在编辑器里和 AI 一起改

配置好 AI 模型后，选好卡种，打开「AI Chat」。可以先问「这张卡的标题颜色在哪改？」，也可以直接要求「把标题改成深蓝色，保留现在的字号和排版」。按 Ctrl + Enter 或 ⌘ + Enter 发送。

- 生成过程中，通过校验的修改会出现在预览里。点「停止生成」会丢弃本轮的临时修改。完成后点一次「撤销」可以撤回整轮改动。
- 手动编辑源码或撤销后可以继续对话。AI 以最新草稿为准，同一卡种最近六轮对话会一起提供给模型。对话留在当前编辑页，不随皮肤保存。
- AI 只改当前卡种。整卡模板可以改 HTML、CSS 和宽度。旧块布局可以改卡片和已有块的 CSS，以及卡片宽度。共享样式和片段仅供 AI 参考。
- 点「保存」才会写入皮肤。清空对话会保留草稿。

## 在 AI 工坊创建皮肤或修改副本

在资源库点「AI 创作」，或在编辑器点「在工坊改副本」。工坊读取已保存的版本，进入前请先保存或撤销当前改动。可以这样描述需求。

> 只改直播卡的副本。用整卡模板做一张无外框的深蓝海报，把头像和昵称放在封面左下角，下面加渐变遮罩。有分区才显示分区，在线人数为 0 时保留。开放遮罩不透明度、头像尺寸和标题颜色供我微调。其他卡片保持原样。

工坊生成后先预览，满意再手动选用。保留挂点名可以沿用之前的微调。

## 手写第一张卡

把下面三个文件放在 ZIP 根目录。示例只设计直播卡，缺少的卡种会使用内置默认皮肤。

**manifest.json**

```json
{
  "schemaVersion": 3,
  "dataVersion": 2,
  "name": "夜航",
  "cards": { "live": { "width": 600 } }
}
```

**live.html**

```html
<article class="night" bn-hook="夜空" bn-edit="background radius">
  <img src="{live.cover}" alt="" bn-if="live.hasCover">
  <header>
    <img src="{creator.avatar}" alt="" bn-hook="头像" bn-edit="diameter radius">
    <b>{creator.name}</b>
  </header>
  <h2 bn-hook="标题" bn-edit="color size weight">{live.title}</h2>
  <p bn-if="stats.currentViewers">在线 {stats.currentViewers}</p>
</article>
```

**live.css**

```css
.night { display: grid; gap: 14px; background: #102136; color: #f7fbff; padding: 24px; overflow-wrap: anywhere; }
.night > img { width: 100%; border-radius: 12px; }
.night header { display: flex; gap: 10px; align-items: center; }
.night header img { width: 44px; height: 44px; border-radius: 50%; object-fit: cover; }
.night h2, .night p { margin: 0; }
```

## 绑定数据和开放微调

| 写法 | 出图时的行为 |
| --- | --- |
| `{creator.name}` | 在文本或图片的 `alt` 里插入经过转义的值。编辑器按卡种列出可用字段。 |
| `<img src="{creator.avatar}" alt="">` | 图片字段必须独占整个 `src`。地址为空时移除图片。直播封面有默认占位图，要在无封面时隐藏图片可加 `bn-if="live.hasCover"`。包内图片可写 `asset:assets/logo.png`。 |
| `bn-if="live.category"` | 缺值、空字符串或假值时移除整个元素。数字 0 保留。字段名不加花括号。 |
| `bn-else` | 紧跟同级的 `bn-if`，只在前一个条件不成立时显示。不能接在循环后面。 |
| `bn-for="post.images"` | 按顺序重复当前元素。配图最多 36 张，其他列表最多 64 项。循环内使用 `{item.src}` 等字段和从 1 开始的 `{item.index}`，不支持嵌套循环。 |
| `bn-limit="9"` | 与 `bn-for` 一起用。可填 1 到 64，仍受列表上限约束。有剩余时，最后一项的 `{item.remaining}` 给出剩余数量。 |
| `bn-state="live.state"` | 输出可供 CSS 使用的 `data-state`。直播可取 `streaming`、`ended`、`offline`。附件和奖项见下文。 |
| `--bn-row-color` | 锐评卡的作者配色，取六位十六进制色值。单人卡从模板顶层元素继承，榜单卡从各行的 `bn-for` 元素继承，可用 `var(--bn-row-color,#fb7299)`。 |
| `bn-meter="item.score"` | 把数字限制在 0 到 100，写入 CSS 变量 `--bn-value`，可用 `width: var(--bn-value)` 画进度条。 |
| `<div bn-include="sign"></div>` | 在当前位置展开 `partials/sign.html`，从当前卡片读取字段。 |
| `bn-hook="作者"` | 给可微调区域命名。同一卡种中同名区域联动，每张卡最多 40 个名称。 |
| `bn-edit="color size"` | 只开放列出的属性，用空格分隔。省略时开放全部微调项。 |

### 作品、预约和转发

作品卡里的预约也由皮肤绘制。下面的模板把预约信息排成一条票根。按钮文案缺失时，只保留左侧内容。

```html
<section bn-if="post.isLocked">
  <img src="{locked.icon}" alt="">
  <strong>{locked.title}</strong><p>{locked.hint}</p>
</section>
<div bn-else>
  <h2 bn-if="post.title">{post.title}</h2>
  <div class="copy" bn-rich="post.text" bn-hook="正文" bn-edit="size color"></div>
  <p bn-if="post.notice">{post.notice}</p>
  <figure bn-for="post.images" bn-limit="9">
    <img src="{item.src}" alt="配图 {item.index}">
    <span bn-if="item.remaining">+{item.remaining}</span>
  </figure>
  <section class="ticket" bn-if="attachment.isCard" bn-hook="预约" bn-edit="background radius">
    <div>
      <b>{attachment.title}</b>
      <p bn-for="attachment.lines"><img src="{item.icon}" alt="">{item.text}</p>
    </div>
    <strong bn-if="attachment.button" bn-state="attachment.state">{attachment.button}</strong>
  </section>
  <div bn-repost></div>
</div>
```

```css
.copy { white-space: pre-wrap; overflow-wrap: anywhere; }
.copy [data-part="mention"] { color: #0876b7; }
.copy img, .ticket img { height: 1.2em; vertical-align: middle; }
.ticket { display: flex; align-items: center; gap: 12px; padding: 16px; background: #e2f6ff; }
.ticket > div { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.ticket > strong { padding: 5px 12px; background: #ffda45; color: #19385d; }
.ticket [data-state="disabled"] { background: #dce4ec; }
```

- `{post.text}` 提供纯文字。`bn-rich="post.text"` 保留换行、表情和链接的语义，输出的 `data-part` 包括 `mention`、`topic`、`link`、`link-icon`、`emoji`、`truncated`。标题和提示单独排版。锁定作品只提供可公开的数据。
- `attachment.kind` 可取 `card`、`video`、`goods`。按钮的 `attachment.state` 可取 `enabled`、`disabled`。视频可用 `attachment.cover`、`attachment.duration`、`attachment.subtitle`，商品循环 `attachment.goods` 可用 `item.cover`、`item.title`、`item.price`。
- `<div bn-repost></div>` 用当前模板呈现被转发作品。要简化原文，用 `<div bn-repost="quote"></div>` 并提供 `partials/quote.html`。片段中的 `{creator.name}` 属于原作者，正文也可单独用 `bn-rich`。
- `bn-include`、`bn-rich`、`bn-repost` 和 `bn-cloud` 都写在空元素上，放在循环外。每篇作品只能插入一次富文本，每张卡只能声明一次转发和一次词云画布。

### 锐评和词云

| 卡种 | 常用字段和列表 |
| --- | --- |
| 单人锐评 | `creator.initial` 为昵称首字，`creator.color` 为订阅配色。`report.verdict`、`report.score` 和 `report.days`。循环 `report.highlights` 读取 `item.label`、`item.comment`。 |
| 榜单锐评 | 三个列表都有 `item.name`、`item.initial`、`item.avatar` 和 `item.color`。`board.awards` 读取名字、头像和 `item.reason`，`bn-state="item.award"` 可区分 `pigeon` 和 `diligent`。`board.rows` 有 `item.comment`，`board.scores` 有 `item.score`。 |
| 弹幕词云 | `cloud.title`、`cloud.date`、`cloud.duration`、`cloud.messages`、`cloud.senders`。用 `<div class="cloud" bn-cloud></div>` 放置画布，或循环 `cloud.words` 读取 `item.word`。 |

词云由 BN 绘制。皮肤可以设置画布尺寸、字体、形状和三档颜色。默认形状为椭圆，设为 `rect` 可使用矩形。每档用空格分隔多个三位或六位十六进制颜色。

```css
.cloud canvas {
  display: block;
  width: 100%;
  height: 360px;
  --bn-cloud-shape: rect;
  --bn-cloud-top: #0c497b #0876b7;
  --bn-cloud-mid: #227cab;
  --bn-cloud-tail: #517ca3;
}
```

### 微调属性

挂点名称最多 48 个字符，可用中英文、数字、下划线、短横线和非开头空格。可调属性包括背景 `background`、文字颜色 `color`、字号 `size`、字重 `weight`、字体 `font`、圆角 `radius`、描边 `stroke`、投影 `shadow`、直径 `diameter`、整层不透明度 `opacity`（0–100%）和背景模糊 `blur`（0–40 px）。要单独改变遮罩透明度，请让遮罩和文字处于不同的兄弟元素中。

## 文件约定

- 每种模板在清单 `cards` 中声明宽度（240–1200 px），同名的 `.html` 写片段，`.css` 可选。可选的 `shared.css` 先于卡种样式加载，只影响整卡模板。
- 卡种名为 `live`、`post`、`superchat`、`membership`、`roastSolo`、`roastBoard` 和 `wordcloud`。缺少的卡种使用出厂皮肤，不套用此包的 `shared.css`。
- 可放 16 个 `partials/名称.html`。名称以小写字母开头，最多 40 位，只用小写字母、数字、`_` 和 `-`，保留名 `constructor` 除外。每份片段都要被引用，并符合所有引用它的卡种的字段表。禁止循环引用，每张卡最多展开 32 次、嵌套 6 层，含片段的源码总计不超过 128 KiB。
- 每份 HTML 限 32 KiB，每份 CSS 限 16 KiB，按 UTF-8 计算。素材放在 `assets/`，最多 12 个，每个最多 5 MiB。
- 只使用允许的标签、样式和数据字段。脚本、事件属性和外链资源会被清除或拒收。请查看导入及预览警告，确认布局仍符合预期。
- 一个包可同时包含整卡模板和原有块布局，同一卡种只能选一种。旧的 `card-skin.json` 包仍可导入。分享新模板前，请确认对方的 BN 已支持整卡模板。
