"""日常回归：本机单人模式 + 模拟模型，跑完整主线。
交代事情 → 定 SOP → 补充资料 → 逐步确认 → 成果 → 阅读编辑 → 逐项删除 → 占位与当场停 → 四种看法 → 清空全部。
界面改了导致失败时：脚本会打印当时页面的结构，对着它改定位，不要加等待。
用法：E2E_BASE_URL=http://localhost:8090 python3 e2e/main_flow.py（一般由 scripts/regress.sh 调用）。"""
import asyncio, os, re
from pathlib import Path
from playwright.async_api import async_playwright, expect

B = os.environ.get("E2E_BASE_URL", "http://localhost:8090")
S = Path(os.environ.get("E2E_OUT", "/tmp/e2e-out")); S.mkdir(parents=True, exist_ok=True)
expect.set_options(timeout=20_000)

async def new_task(page, text):
    await page.goto(B + "/", wait_until="domcontentloaded")
    await expect(page.get_by_test_id("signed-in-account")).to_be_visible()
    await page.get_by_label("描述你想完成的事").fill(text)
    await page.get_by_role("button", name="交给 AI").click()
    await expect(page).to_have_url(re.compile(r"/tasks/[^/]+$"))
    card = page.get_by_test_id("sop-card")
    await expect(card).to_be_visible()
    return card

async def run_to_done(page):
    done = page.get_by_text("全部完成，成果已挂在任务清单里这件事下面").first
    confirm = page.get_by_role("button", name=re.compile(r"^确认($|[^ ])"))
    supply = page.get_by_role("button", name=re.compile(r"^(补充好了，开始做|信息已够，直接开始)$"))
    stops = []
    for _ in range(8):
        await expect(done.or_(confirm).or_(supply).first).to_be_visible()
        if await done.is_visible(): break
        if await supply.is_visible():
            await page.get_by_label("你的补充").fill("今天的素材：一位老板用工作台把每天的朋友圈交给 AI 起草。")
            await supply.click(); await expect(supply).to_have_count(0); stops.append("补充")
        else:
            await confirm.first.click(); await expect(confirm).to_have_count(0); stops.append("确认")
    await expect(done).to_be_visible()
    return stops

async def main():
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(headless=True)
        page = await (await browser.new_context(viewport={"width": 1280, "height": 1800})).new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        try:
            card = await new_task(page, "帮我写 3 条朋友圈文案，推广工作台")
            start = page.get_by_role("button", name="确认，开始做")
            await expect(card).to_contain_text("这件事还没有 SOP，先一起定一套")
            await expect(start).to_be_disabled()
            print("1 ok: 没有 SOP 时先定 SOP，不能直接开始")

            await card.get_by_label("SOP 名称").fill("回归朋友圈 SOP")
            await card.get_by_role("button", name="核对无误，存为我的 SOP").click()
            await expect(card).to_contain_text("引用你的 SOP「回归朋友圈 SOP」")
            await expect(start).to_be_enabled()
            await start.click()
            await expect(page).to_have_url(re.compile(r"/tasks/[^/]+$"))
            task_url = page.url
            stops = await run_to_done(page)
            assert stops == ["确认", "补充", "确认"], stops
            print("2 ok: 按 SOP 跑完：确认 → 人工补充 → 确认；一个对象一张卡")

            await page.goto(B + "/tasks", wait_until="domcontentloaded")
            row = page.get_by_test_id("task-row").filter(has_text="回归：三条朋友圈")
            await expect(row).to_be_visible()
            await expect(row).to_contain_text("4 份成果")
            await expect(row.get_by_role("link", name=re.compile("朋友圈第 2 条"))).to_be_visible()
            print("3 ok: 任务清单里有这件事和 4 份成果")

            await page.goto(B + "/materials", wait_until="domcontentloaded")
            await expect(page.get_by_text("朋友圈第 1 条").first).to_be_visible()
            print("4 ok: 确认过的产出按 SOP 指定的位置归档进了知识库")

            card = await new_task(page, "再写 3 条朋友圈文案，面向门店老板")
            await expect(card).to_contain_text("引用你的 SOP「回归朋友圈 SOP」")
            second_url = page.url
            print("5 ok: 同类的第二件事复用已有 SOP，不新建")

            # —— 阅读与编辑 ——
            await page.goto(B + "/tasks", wait_until="domcontentloaded")
            await row.get_by_role("link", name=re.compile("朋友圈第 2 条")).click()
            await expect(page.get_by_role("heading", name="朋友圈第 2 条")).to_be_visible()
            doc = page.get_by_test_id("doc-area")
            await expect(doc.locator("strong", has_text="第 2 条正文")).to_be_visible()
            await expect(doc.locator("li")).to_have_count(2)
            await expect(doc).not_to_contain_text("**")
            await page.get_by_role("button", name="修改", exact=True).click()
            editor = doc.locator("[contenteditable=true]")
            await editor.click(); await page.keyboard.press("Control+End"); await page.keyboard.type("人工加的一句")
            await page.get_by_role("button", name="保存", exact=True).click()
            await expect(page.get_by_text("已保存修改")).to_be_visible()
            await page.reload(wait_until="domcontentloaded")
            await expect(page.get_by_test_id("doc-area")).to_contain_text("人工加的一句")
            await expect(page.get_by_test_id("doc-area").locator("strong", has_text="第 2 条正文")).to_be_visible()
            await page.screenshot(path=str(S / "doc.png"), clip={"x": 0, "y": 0, "width": 1280, "height": 900})
            print("6 ok: 成果按文档排版显示，在线修改后刷新还在、格式没丢")

            # —— 删除：单份成果 ——
            await page.get_by_role("button", name="删除", exact=True).click()
            dialog = page.get_by_role("alertdialog")
            await expect(dialog).to_contain_text("会保留：它所属的任务")
            await dialog.get_by_role("button", name="删除", exact=True).click()
            await expect(page).to_have_url(re.compile(r"/tasks$"))
            await expect(row).to_contain_text("3 份成果")
            await expect(row.get_by_role("link", name=re.compile("朋友圈第 2 条"))).to_have_count(0)
            print("7 ok: 删掉一份成果，任务还在，清单里这件事只剩 3 份")

            # —— 删除：SOP ——
            await page.goto(B + "/playbooks", wait_until="domcontentloaded")
            await page.get_by_role("button", name="删除 SOP「回归朋友圈 SOP」").click()
            dialog = page.get_by_role("alertdialog")
            await expect(dialog).to_contain_text("用过它的 2 件任务")
            await dialog.get_by_role("button", name="删除", exact=True).click()
            await expect(page.get_by_role("heading", name="回归朋友圈 SOP")).to_have_count(0)
            await page.goto(task_url, wait_until="domcontentloaded")
            await page.get_by_role("button", name=re.compile("步骤和 SOP")).click()
            await expect(page.get_by_test_id("task-sop")).to_contain_text("这套 SOP 已删除")
            await page.goto(B + "/tasks", wait_until="domcontentloaded")
            await expect(row).to_contain_text("3 份成果")
            print("8 ok: 删掉 SOP，用过它的任务和成果都还在，并标出 SOP 已删除")

            # —— 删除：任务（连同归档文件）——
            await page.goto(B + "/tasks?by=project", wait_until="domcontentloaded")  # 任务树看法里每一行有删除
            await page.get_by_role("button", name=re.compile("已完成 1 件")).click()
            await row.get_by_role("button", name=re.compile("^删除")).click()
            dialog = page.get_by_role("alertdialog")
            await expect(dialog).to_contain_text("名下的 3 份成果")
            await dialog.get_by_label(re.compile("同时删除它归档到知识库的 3 份产出文件")).check()
            await dialog.get_by_role("button", name="删除", exact=True).click()
            await expect(page.get_by_test_id("task-row")).to_have_count(1)
            await page.goto(B + "/materials", wait_until="domcontentloaded")
            await expect(page.get_by_role("heading", name="知识库").first).to_be_visible()
            await expect(page.get_by_text("朋友圈第 1 条")).to_have_count(0)
            print("9 ok: 删掉任务，成果和勾选的归档文件一起清掉，另一件任务不受影响")

            # —— 资料不足先占位，到要确认的那一步一起问 ——
            card = await new_task(page, "占位回归：写两条朋友圈")
            await card.get_by_label("SOP 名称").fill("占位回归 SOP")
            await card.get_by_role("button", name="核对无误，存为我的 SOP").click()
            await expect(page.get_by_role("button", name="确认，开始做")).to_be_enabled()
            await page.get_by_role("button", name="确认，开始做").click()
            confirm = page.get_by_role("button", name=re.compile(r"^确认这一步"))
            await expect(confirm).to_be_visible()
            await expect(page.get_by_role("button", name="补充好了，开始做")).to_have_count(0)
            decision = page.get_by_text("客单价是多少？")
            await expect(decision).to_be_visible()
            await expect(page.get_by_text("用哪张配图？")).to_be_visible()
            await expect(page.get_by_role("heading", name=re.compile("做好了，有 2 处需要你补充"))).to_be_visible()
            await expect(page.get_by_test_id("held-badge")).to_have_count(2)
            await expect(page.get_by_test_id("item-card")).to_have_count(4)
            await page.screenshot(path=str(S / "held.png"), clip={"x": 0, "y": 0, "width": 1280, "height": 1400})
            await page.get_by_role("button", name="补上 素材一 的待补充").click()
            await page.get_by_label("待补充的答案").fill("客单价 399")
            await page.get_by_role("button", name="补上", exact=True).click()
            await page.get_by_role("button", name="采用", exact=True).click()
            await expect(page.get_by_role("button", name="补上 素材一 的待补充")).to_have_count(0)
            await expect(page.get_by_test_id("held-badge")).to_have_count(2)
            await confirm.click()
            await expect(page.get_by_text("全部完成，成果已挂在任务清单里这件事下面").first).to_be_visible()
            await expect(page.get_by_test_id("held-badge")).to_have_count(0)
            await page.goto(B + "/tasks", wait_until="domcontentloaded")
            held_row = page.get_by_test_id("task-row").filter(has_text="回归：占位")
            await expect(held_row).to_contain_text("4 份成果")
            await expect(held_row.get_by_role("link", name=re.compile("初稿二"))).to_be_visible()
            print("10 ok: 资料不足的两步先占位不停，到要确认的那一步一次问完；补上、确认后 4 份成果入册")

            # —— 逐步骤开关：开启“这一步有疑问必须当场停”后，有疑问立即停下 ——
            card = await new_task(page, "占位回归（当场停）：写两条朋友圈")
            step1 = page.get_by_test_id("step-1")
            toggle = step1.get_by_label("这一步有疑问必须当场停")
            await expect(toggle).not_to_be_checked()
            await toggle.click()
            await expect(toggle).to_be_checked()
            await page.screenshot(path=str(S / "confirm_stop_toggle.png"), clip={"x": 0, "y": 0, "width": 1280, "height": 1400})
            await card.get_by_label("SOP 名称").fill("当场停回归 SOP")
            await card.get_by_role("button", name="核对无误，存为我的 SOP").click()
            await expect(page.get_by_role("button", name="确认，开始做")).to_be_enabled()
            # 在业务 SOP 页检查流转图与编辑开关也同步显示
            task_confirm_url = page.url
            await page.goto(B + "/playbooks", wait_until="domcontentloaded")
            await expect(page.get_by_text("做完直接往下；有疑问必须当场停")).to_be_visible()
            sop_sec = page.locator("section").filter(has=page.get_by_role("heading", name="当场停回归 SOP"))
            await sop_sec.get_by_role("button", name="调整步骤").click()
            await expect(page.get_by_label("第 1 步有疑问必须当场停")).to_be_checked()
            await page.screenshot(path=str(S / "playbooks_stop_toggle.png"), clip={"x": 0, "y": 0, "width": 1280, "height": 1400})
            await page.goto(task_confirm_url, wait_until="domcontentloaded")
            await page.get_by_role("button", name="确认，开始做").click()
            # 第一步开了“有疑问必须当场停”，有疑问时立即停在第一步，不标占位、也不提前跑第二步
            confirm = page.get_by_role("button", name=re.compile(r"^确认这一步"))
            await expect(confirm).to_be_visible()
            await expect(page.get_by_text("客单价是多少？")).to_be_visible()
            await expect(page.get_by_text("用哪张配图？")).to_have_count(0)
            await expect(page.get_by_test_id("held-badge")).to_have_count(0)
            await page.screenshot(path=str(S / "stopped_on_question.png"), clip={"x": 0, "y": 0, "width": 1280, "height": 1400})
            # 10c: 在决定卡里直接附文字文件（自动入知识库并引用）+ 附 PNG 截图，不打字就能直接点“按补充重做这一步”
            dec_card = page.get_by_test_id("decision-card").first
            img_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
            import base64
            (S / "price_ref.txt").write_text("最新报价口径：客单价 399 元", encoding="utf-8")
            (S / "price_shot.png").write_bytes(base64.b64decode(img_b64))
            extra = dec_card.get_by_test_id("supplement-composer").filter(has=page.get_by_label("补充意见", exact=True))
            await extra.locator('input[type="file"]').set_input_files([str(S / "price_ref.txt"), str(S / "price_shot.png")])
            await expect(dec_card.get_by_test_id("cited-material")).to_have_count(1)
            await expect(dec_card.get_by_test_id("attached-image")).to_have_count(1)
            await page.screenshot(path=str(S / "stopped_on_question_attached.png"), clip={"x": 0, "y": 0, "width": 1280, "height": 1400})
            redo_btn = dec_card.get_by_role("button", name=re.compile(r"^按(补充|回答)重做$"))
            await expect(redo_btn).to_be_enabled()
            await redo_btn.click()
            # 重做后模型收到了附带的报价资料与图片，待补充消失，步骤继续往下走，第二步占位并在第三步“定稿”集中问
            await expect(page.get_by_text("用哪张配图？")).to_be_visible()
            await page.get_by_role("button", name=re.compile("步骤和 SOP")).click()
            await page.get_by_role("button", name="核对报价口径", exact=True).click()
            sheet = page.get_by_test_id("step-sheet")
            await expect(sheet).to_contain_text("价格：399元（已结合补充资料和图片确认）")
            await page.keyboard.press("Escape")
            await expect(sheet).to_have_count(0)
            await expect(page.get_by_text("用哪张配图？")).to_be_visible()
            await expect(page.get_by_test_id("held-badge")).to_have_count(1)
            await confirm.click()
            await expect(page.get_by_text("全部完成，成果已挂在任务清单里这件事下面").first).to_be_visible()
            print("10b+10c ok: 开启当场停后有疑问立即停；在决定卡里直接附文件与截图可一键重做并把资料+图传给模型")

            # —— 任务清单的四种看法：同一批任务，换看法不丢任务 ——
            await page.goto(B + "/tasks", wait_until="domcontentloaded")
            switch = page.get_by_test_id("view-switch")
            await expect(page.get_by_test_id("signed-in-account")).to_be_visible()
            await expect(page.get_by_test_id("task-row")).to_have_count(3)  # 第二件事、占位、当场停
            total = 3
            await switch.get_by_role("link", name="画册", exact=True).click()
            await expect(page.get_by_test_id("task-gallery").get_by_test_id("task-card")).to_have_count(total)
            await switch.get_by_role("link", name="表格", exact=True).click()
            await expect(page.get_by_test_id("task-table-row")).to_have_count(total)
            await switch.get_by_role("link", name="任务树", exact=True).click()
            await expect(page.get_by_role("group", name="怎么分组")).to_be_visible()
            await switch.get_by_role("link", name="清单", exact=True).click()
            await expect(page.get_by_test_id("task-row")).to_have_count(total)
            print("10d ok: 清单 / 任务树 / 画册 / 表格四种看法切换，任务一件不少")

            # —— 清空全部 ——
            await page.goto(B + "/settings", wait_until="domcontentloaded")
            await page.get_by_role("button", name="全部删除", exact=True).click()
            dialog = page.get_by_role("alertdialog")
            wipe = dialog.get_by_role("button", name="全部删除", exact=True)
            await expect(wipe).to_be_disabled()
            await dialog.get_by_label("输入确认文字").fill("删除全部")
            await wipe.click()
            await expect(page.get_by_text("已全部删除")).to_be_visible()
            await page.goto(B + "/tasks", wait_until="domcontentloaded")
            await expect(page.get_by_text("还没有交给 AI 的事")).to_be_visible()
            await page.goto(second_url, wait_until="domcontentloaded")
            await expect(page.get_by_test_id("sop-card")).to_have_count(0)
            print("11 ok: 输入确认文字后清空全部数据，任务清单为空")
            assert not errors, errors
        except Exception:
            print("FAILED at", page.url)
            print((await page.locator("body").aria_snapshot())[:5000])
            await page.screenshot(path=str(S / "failure.png"))
            raise
        await browser.close()

asyncio.run(main())
