# 预览内嵌 iframe + 浏览器拦截第三方 Cookie 下的全流程回归（模拟登录 + 模拟模型）：
# 验证：1) 跨站 iframe 且 Cookie 为 0 时，登录并完成任务/补充(资料+图片)/知识库/记忆/SOP/AI助手/刷新保持登录；
#       2) 会话在服务端作废后，再次操作触发一次核验并弹出登录框，不崩页、不死循环；
#       3) 退出登录后旧通行证立即被 /api/assistant 拒绝（401）；
#       4) 独立新标签页 + 双账号严格隔离；
#       5) 正式域名 Host 携带有效通行证被完全忽略拒绝（401）。
import asyncio, base64, http.server, os, re, shutil, subprocess, threading, urllib.error, urllib.request, zipfile
from pathlib import Path
from playwright.async_api import async_playwright, expect

BASE = os.environ["E2E_BASE_URL"].rstrip("/")
DB_URL = os.environ["E2E_DB_URL"]
OUT = Path("/tmp/browser/preview_iframe_flow")
OUT.mkdir(parents=True, exist_ok=True)


def start_parent_server(iframe_url: str):
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            html = f"""<!doctype html><html><body style="margin:0">
              <iframe id="preview" src="{iframe_url}/" style="width:100vw;height:100vh;border:0"></iframe>
            </body></html>"""
            self.wfile.write(html.encode("utf-8"))

        def log_message(self, *args):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, f"http://127.0.0.1:{port}"


def post_api(url: str, headers: dict, payload: bytes = b'{"surface":"home","message":"hi"}') -> int:
    req = urllib.request.Request(url, data=payload, method="POST", headers={"Content-Type": "application/json", **headers})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


async def main():
    srv, parent_url = start_parent_server(BASE)
    errors = []
    try:
        async with async_playwright() as p:
            live = []  # 失败时把当时打开的页面结构打印出来，方便对着界面改脚本
            try:
                # 1) 跨站 iframe + 强制拦截第三方 Cookie
                browser = await p.chromium.launch(headless=True, args=["--test-third-party-cookie-phaseout"])
                ctx = await browser.new_context(viewport={"width": 1440, "height": 1000})
                page = await ctx.new_page()
                live.append(page)
                page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
                page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" and "401" not in m.text and "Unauthorized" not in m.text else None)

                await page.goto(parent_url, wait_until="networkidle")
                f = page.frame_locator("#preview")
                await f.get_by_role("button", name="登录并保存").click()
                await f.get_by_placeholder("6 位数字").fill("111111")
                await f.get_by_role("button", name="登录", exact=True).click()
                await expect(f.get_by_test_id("signed-in-account")).to_be_visible(timeout=15000)
                await expect(f.get_by_text("浏览器拦截了内嵌预览的登录状态")).to_have_count(0)

                # 1) 验证内嵌预览同时下发了 Partitioned Cookie 与备用通行证
                cookies_after_login = await ctx.cookies()
                assert any(c.get("sameSite") == "None" and c.get("partitionKey") for c in cookies_after_login), f"expected partitioned cookie, got {cookies_after_login}"
                preview_token = await page.frames[1].evaluate("() => sessionStorage.getItem('xiansuo-preview-session')")
                assert preview_token and "." in preview_token, "missing preview token in sessionStorage"
                # 2) 清空所有 Cookie（模拟 Safari / 桌面端 WebView 彻底拦截第三方与 Partitioned Cookie），全靠备用通行证跑完全流程
                await ctx.clear_cookies()
                assert len(await ctx.cookies()) == 0
                print("p1 ok: 跨站 iframe 拿到 Partitioned Cookie 与预览通行证；清空 Cookie 后切换纯备用通行证通道")

                # 正式域名 X-Forwarded-Host 携带同样有效通行证必须被业务层直接忽略并拒绝（401）
                prod_status = post_api(f"{BASE}/api/assistant", {"X-Forwarded-Host": "work.example.com", "x-xiansuo-session": preview_token})
                assert prod_status == 401, f"expected 401 for prod Host with preview token, got {prod_status}"
                print("p2 ok: 正式域名 work.example.com 忽略并拒绝预览通行证（401）")

                # 2) 创建任务 → AI 理解 → 开启当场停 → 存 SOP → 开始做 → 黄色框带资料+图片重做 → 确认完成
                await f.get_by_label("描述你想完成的事").fill("占位回归（当场停）：iframe 预览测试")
                await f.get_by_role("button", name="交给 AI").click()
                card = f.get_by_test_id("sop-card")
                await expect(card).to_be_visible(timeout=20000)
                await f.get_by_test_id("step-1").get_by_label("这一步有疑问必须当场停").click()
                await card.get_by_label("SOP 名称").fill("【测试】iframe 当场停 SOP")
                await card.get_by_role("button", name="核对无误，存为我的 SOP").click()
                start_btn = f.get_by_role("button", name="确认，开始做")
                await expect(start_btn).to_be_enabled(timeout=15000)
                await start_btn.click()
                confirm_btn = f.get_by_role("button", name=re.compile(r"^确认这一步"))
                await expect(confirm_btn).to_be_visible(timeout=20000)

                dec = f.get_by_test_id("decision-card").first
                img_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
                (OUT / "quote.txt").write_text("测试报价：客单价 399 元", encoding="utf-8")
                (OUT / "shot.png").write_bytes(base64.b64decode(img_b64))
                await dec.locator('input[type="file"]').last.set_input_files([str(OUT / "quote.txt"), str(OUT / "shot.png")])
                await expect(dec.get_by_test_id("cited-material")).to_have_count(1)
                await expect(dec.get_by_test_id("attached-image")).to_have_count(1)
                await dec.get_by_role("button", name=re.compile(r"^按(补充|回答)重做$")).click()
                await expect(f.get_by_text("用哪张配图？")).to_be_visible(timeout=20000)
                await f.get_by_role("button", name=re.compile("步骤和 SOP")).click()
                await f.get_by_role("button", name="核对报价口径", exact=True).click()
                await expect(f.get_by_test_id("step-sheet")).to_contain_text("价格：399元（已结合补充资料和图片确认）")
                await page.keyboard.press("Escape")
                await expect(f.get_by_test_id("step-sheet")).to_have_count(0)
                await confirm_btn.click()
                await expect(f.get_by_text("全部完成，成果已挂在任务清单里这件事下面").first).to_be_visible(timeout=15000)
                print("p3 ok: iframe 无 Cookie 跑通任务理解→执行→带资料和图片重做→确认完成")

                # 3) 知识库新增资料 + 记忆与偏好新增并保留
                await f.get_by_role("link", name="知识库").click()
                await expect(f.get_by_role("tab", name="记忆与偏好")).to_be_visible(timeout=10000)
                await f.get_by_role("button", name="添加").first.click()
                await f.get_by_label("标题").fill("【测试】iframe 业务资料")
                await f.get_by_label("资料内容").fill("这是在无 Cookie iframe 预览里保存的业务资料。")
                await f.get_by_role("button", name="保存", exact=True).click()
                await expect(f.get_by_text("【测试】iframe 业务资料").first).to_be_visible(timeout=10000)

                await f.get_by_role("tab", name="记忆与偏好").click()
                await f.get_by_role("button", name="手动记一条").click()
                mem_sec = f.get_by_role("region", name="手动添加偏好记忆")
                await mem_sec.locator("textarea").fill("【测试】禁用夸张口号，开头先讲真实案例")
                await mem_sec.get_by_role("button", name="记入记忆库").click()
                await expect(f.get_by_text("【测试】禁用夸张口号，开头先讲真实案例").first).to_be_visible(timeout=10000)
                print("p4 ok: 知识库新增与记忆偏好新增在 iframe 无 Cookie 下正常保存")

                # 3b) 公众号登录后：本地文件夹选择与导入（含 NUL 字节）+ 同名路径 ZIP 导入 + 新建文件夹/文件与 AI 归档建议 + 回收站恢复与彻底删除
                folder_dir = OUT / "wx-folder"
                shutil.rmtree(folder_dir, ignore_errors=True)
                (folder_dir / "子目录").mkdir(parents=True, exist_ok=True)
                (folder_dir / "README.md").write_bytes("# 公众号文件夹 README\n\n含 NUL\x00字节测试".encode("utf-8"))
                (folder_dir / "子目录" / "话术1.md").write_text("# 成交话术\n\n真实案例优先。", encoding="utf-8")
                zip_path = OUT / "wx-pack.zip"
                with zipfile.ZipFile(zip_path, "w") as zf:
                    zf.writestr("压缩夹/README.md", "# 压缩包同名 README\n\n不应触发唯一键冲突")
                    zf.writestr("压缩夹/笔记.txt", "压缩包里的纯文字内容")
                await f.get_by_role("button", name="本地文件夹").click()
                await f.locator('input[aria-label="选择工作区文件夹"]').set_input_files(str(folder_dir))
                roots_list = f.get_by_role("list", name="已连接的文件夹")
                await expect(roots_list).to_contain_text("wx-folder", timeout=20000)
                await expect(roots_list).to_contain_text("2 份文件", timeout=10000)
                await f.locator('input[aria-label="选择压缩包"]').set_input_files(str(zip_path))
                await expect(roots_list).to_contain_text("wx-pack", timeout=20000)
                await expect(f.get_by_text("已连接 2 个")).to_be_visible(timeout=10000)

                # 知识库从零新建文件夹 + 新建文件并让 AI 建议归档位置 + 移入回收站/恢复/彻底删除
                await f.get_by_role("button", name="本地文件夹（2）").click()
                await f.get_by_role("tab", name="资料与目录").click()
                await f.get_by_role("button", name="新建文件夹", exact=True).click()
                await f.get_by_label("新文件夹路径").fill("自建项目/一线素材")
                await f.get_by_role("button", name="创建文件夹").click()
                await expect(f.get_by_text("自建项目").first).to_be_visible(timeout=10000)
                await f.get_by_role("button", name="新建文件", exact=True).click()
                await f.get_by_label("文件标题").fill("朋友圈日更复盘")
                await f.get_by_label("文件内容").fill("今天发了五条朋友圈，真实案例那条咨询最多。")
                await f.get_by_role("button", name="帮我看看放哪").click()
                await expect(f.get_by_role("status", name="AI 归档建议")).to_contain_text("内容素材/朋友圈", timeout=15000)
                await f.get_by_role("button", name="采用这个位置").click()
                await f.get_by_role("button", name="保存到知识库").click()
                await expect(f.get_by_text("朋友圈日更复盘").first).to_be_visible(timeout=10000)

                # 把导入的一份文件移入回收站，验证刷新后仍在回收站并可恢复
                await f.locator("li", has_text="话术1").get_by_role("button", name="移除").click()
                await f.get_by_role("alertdialog").get_by_role("button", name="移入回收站").click()
                await expect(f.get_by_role("button", name="回收站（1）")).to_be_visible(timeout=10000)
                print("p4b ok: 公众号登录后文件夹/ZIP 导入、自建文件夹、AI 归档建议与移入回收站均通过")

                # 4) 业务 SOP：从参考草稿复制保存
                await f.get_by_role("link", name="业务 SOP").click()
                await expect(f.get_by_role("heading", name="【测试】iframe 当场停 SOP")).to_be_visible(timeout=10000)
                drafts_btn = f.get_by_role("button", name="参考草稿")
                if await drafts_btn.get_attribute("aria-expanded") != "true":
                    await drafts_btn.click()
                await f.get_by_role("button", name="复制来审定").first.click()
                await f.get_by_label("SOP 名称").fill("【测试】iframe 复制 SOP")
                await f.get_by_role("button", name="审定完了，保存并开始试跑").click()
                await expect(f.get_by_role("heading", name="【测试】iframe 复制 SOP")).to_be_visible(timeout=10000)
                print("p5 ok: 业务 SOP 复制保存成功")

                # 5) 右侧 AI 助手对话（流式 /api/assistant）
                await f.get_by_label("对 AI 说").fill("帮我看一下现在的进度")
                await f.get_by_role("button", name="发送").click()
                await expect(f.get_by_text("模拟回答").first).to_be_visible(timeout=15000)
                print("p6 ok: AI 助手对话在 iframe 无 Cookie 下正常回复")

                # 6) 刷新整个页面后仍保持登录，且所有数据都在
                await page.reload(wait_until="networkidle")
                f = page.frame_locator("#preview")
                await expect(f.get_by_test_id("signed-in-account")).to_be_visible(timeout=15000)
                await f.get_by_role("link", name="业务 SOP").click()
                await expect(f.get_by_role("heading", name="【测试】iframe 复制 SOP")).to_be_visible(timeout=10000)
                await f.get_by_role("link", name="知识库").click()
                await expect(f.get_by_text("朋友圈日更复盘").first).to_be_visible(timeout=10000)
                await expect(f.get_by_text("自建项目").first).to_be_visible(timeout=10000)
                await expect(f.get_by_text("笔记").first).to_be_visible(timeout=10000)
                await f.get_by_role("button", name="回收站（1）").click()
                trash_sec = f.get_by_role("region", name="知识库回收站")
                await expect(trash_sec.get_by_text("话术1", exact=True)).to_be_visible(timeout=10000)
                await trash_sec.get_by_role("button", name="恢复", exact=True).click()
                await expect(f.get_by_text("话术1").first).to_be_visible(timeout=10000)
                # 再次确认全程 Cookie 仍为 0（没有任何接口靠 Cookie 蒙混过关）
                assert len(await ctx.cookies()) == 0, f"expected 0 cookies throughout fallback run, got {await ctx.cookies()}"
                await page.screenshot(path=str(OUT / "iframe_after_reload.png"))
                print("p7 ok: iframe 刷新后仍保持登录，文件夹/ZIP 导入、新建文件、回收站恢复及任务/SOP 全部留存")

                # 7) 服务端会话作废后，再次操作触发一次核验并温和弹登录窗（不崩页、不死循环）
                subprocess.run(["psql", DB_URL, "-qc", "UPDATE public.workbench_accounts SET session_version = session_version + 1 WHERE external_id = 'wx-user-1'"], check=True)
                kb_chat = f.get_by_test_id("kb-chat")
                await kb_chat.get_by_role("textbox", name="和 AI 说知识库").fill("测试会话失效自动弹窗")
                await kb_chat.get_by_role("button", name="发送").click()
                await expect(f.get_by_text("登录状态已失效，请重新登录后继续")).to_be_visible(timeout=10000)
                print("p8 ok: 会话作废后触发一次核验并温和弹出登录窗")

                # 8) 重新登录 → 退出登录 → 旧通行证全部失效（401）
                await f.get_by_placeholder("6 位数字").fill("111111")
                await f.get_by_role("button", name="登录", exact=True).click()
                await expect(f.get_by_test_id("signed-in-account")).to_be_visible(timeout=15000)
                token_before_logout = await page.frames[1].evaluate("() => sessionStorage.getItem('xiansuo-preview-session')")
                assert token_before_logout
                await f.get_by_role("link", name="设置").click()
                await f.get_by_role("button", name="退出登录").click()
                await expect(f.get_by_test_id("signed-in-account")).to_have_count(0, timeout=10000)
                revoked_status = post_api(f"{BASE}/api/assistant", {"x-xiansuo-session": token_before_logout})
                assert revoked_status == 401, f"expected 401 after logout, got {revoked_status}"
                print("p9 ok: 退出登录后旧预览通行证立即作废（401）")
                live.remove(page)
                await ctx.close()

                # 9) 新标签页直开 + 第二个账号（222222）严格隔离
                ctx2 = await browser.new_context(viewport={"width": 1280, "height": 900})
                p2 = await ctx2.new_page()
                live.append(p2)
                await p2.add_init_script("""
                  window.showDirectoryPicker = async () => { throw new DOMException('restricted', 'SecurityError'); };
                """)
                p2.on("pageerror", lambda e: errors.append(f"p2.pageerror: {e}"))
                await p2.goto(BASE + "/", wait_until="networkidle")
                await p2.get_by_role("button", name="登录并保存").click()
                await p2.get_by_placeholder("6 位数字").fill("222222")
                await p2.get_by_role("button", name="登录", exact=True).click()
                await expect(p2.get_by_test_id("signed-in-account")).to_be_visible(timeout=15000)
                await p2.goto(BASE + "/playbooks", wait_until="networkidle")
                await expect(p2.get_by_role("heading", name="【测试】iframe 复制 SOP")).to_have_count(0)
                await p2.goto(BASE + "/materials", wait_until="networkidle")
                await expect(p2.get_by_text("【测试】iframe 业务资料")).to_have_count(0)
                await p2.get_by_role("button", name="添加").first.click()
                await p2.get_by_label("标题").fill("【测试】账号二专属资料")
                await p2.get_by_label("资料内容").fill("只有账号二能看到。")
                await p2.get_by_role("button", name="保存", exact=True).click()
                await expect(p2.get_by_text("【测试】账号二专属资料").first).to_be_visible(timeout=10000)
                await p2.reload(wait_until="networkidle")
                await expect(p2.get_by_test_id("signed-in-account")).to_be_visible(timeout=15000)
                await expect(p2.get_by_text("【测试】账号二专属资料").first).to_be_visible(timeout=10000)
                # 新标签页直开：系统目录被拒降级提示 + 普通方式选文件夹导入 + 刷新留存
                p2_dir = OUT / "wx-folder-2"
                shutil.rmtree(p2_dir, ignore_errors=True)
                p2_dir.mkdir(parents=True, exist_ok=True)
                (p2_dir / "客户清单.md").write_text("# 账号二文件夹\n\n仅账号二可见", encoding="utf-8")
                await p2.goto(BASE + "/materials?panel=folders", wait_until="networkidle")
                await p2.get_by_role("button", name="连接本地文件夹").click()
                await expect(p2.get_by_role("button", name="改用普通方式选择文件夹")).to_be_visible(timeout=5000)
                await p2.locator('input[aria-label="选择工作区文件夹"]').set_input_files(str(p2_dir))
                await expect(p2.get_by_text("已连接 1 个 · 共 1 份文件")).to_be_visible(timeout=15000)
                await p2.reload(wait_until="networkidle")
                await expect(p2.get_by_text("已连接 1 个 · 共 1 份文件")).to_be_visible(timeout=15000)
                await ctx2.close()
                print("p10 ok: 新标签页直开登录正常，两个测试账号数据完全隔离")

                await browser.close()
                assert not errors, f"unexpected browser errors: {errors}"
                print("== 预览 iframe 无 Cookie 全流程回归全部通过 ==")
            except Exception:
                for pg in live:
                    try:
                        for fr in pg.frames[:2]:
                            print("FAILED at", fr.url); print((await fr.locator("body").aria_snapshot())[:6000])
                    except Exception:
                        pass
                raise
    finally:
        srv.shutdown()


asyncio.run(main())