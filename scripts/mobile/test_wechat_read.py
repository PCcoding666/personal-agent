import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, patch

from PIL import Image, ImageDraw
import run
import wechat_read as wx

GROUP = '测试室(+3.14)'
GOAL = '在手机上打开微信，找到名为“测试室 （+3.14）”的群聊，并读取该群最近的前五条消息。'


def row(text, x, y, w=200, h=40):
    return dict(text=text, box=[x,y,x+w,y+h], confidence=.5)


def chat_list(title=GROUP):
    return [row('微信', 560, 36, 80), row(title, 185, 410), row('微信', 100, 2110),
            row('通讯录', 400, 2110), row('发现',700,2110)]


def chat_page(*texts, title=GROUP+'(7)'):
    image = Image.new('RGB',(1200,2200),'#111111')
    draw = ImageDraw.Draw(image)
    rows = [row(title, 410, 35, 380), row('昨天 20:13', 480, 143)]
    y = 235
    for text in texts:
        if text.startswith('>'):
            draw.rectangle((1050,y,1160,y+110),fill='blue')
            draw.rectangle((600,y,1010,y+110),fill='green')
            rows.append(row(text[1:],740,y+26))
        else:
            draw.rectangle((40,y,150,y+110),fill='pink')
            draw.rectangle((185,y+50,780,y+160+60*text.count('\n')),fill='#2c2c2c')
            rows.append(row('昵称',185,y,240,28))
            for line in text.split('\n'):
                rows.append(row(line,225,y+80))
                y += 60
        y += 200
    return image,rows


class QueryTests(unittest.TestCase):
    def test_voice_group_and_explicit_correction(self):
        self.assertEqual(wx.query(GOAL), (GROUP,5))
        for original in ('我的 手机 中的 微信 有 一个 聊天 叫 Test Space, 的 一个 群, 然后 我 你 看能 不能读 到这 个 群 的 前五 条 消息?',
                         '在手机上打开微信，找到名为‘Test Space’的群聊，并读取该群最近的前五条消息。'):
            self.assertTrue(wx.group_read(dict(goal=original,mode='preview',scenario='generic_mobile'),wx.PACKAGE))
            self.assertEqual(wx.query(original), ('Test Space',5))
        self.assertEqual(wx.query('微信有个聊天叫 Test Space, 的一个群，读取前5条消息'), ('Test Space',5))
        self.assertEqual(wx.query("获取微信中名为 'Test Space' 的群聊的最近三条消息"), ('Test Space',3))
        self.assertEqual(wx.query(GOAL+'\n用户补充的筛选条件：群名是项目 （+3.14）\n仅继续本次只读查询，不执行写入。'),('项目(+3.14)',5))
        for q in ('查看微信群最近5条消息',GOAL.replace('五','30'),GOAL.replace('测试室','测…'),GOAL+'仅看昨天'):
            with self.assertRaises(wx.NeedsInput):
                wx.query(q)
        req=dict(scenario='generic_mobile',mode='preview',goal=GOAL)
        self.assertTrue(wx.group_read(req,wx.PACKAGE))
        self.assertFalse(wx.group_read(req,'other.app'))
        self.assertFalse(wx.group_read({**req,'writeAction':'send'},wx.PACKAGE))
        self.assertFalse(wx.group_read({**req,'mode':'commit_action'},wx.PACKAGE))

    def test_never_tap_snippet_approximation_duplicate_or_truncated_group(self):
        rows = chat_list()
        self.assertIs(wx.list_target(rows, GROUP,1200,2200),rows[1])
        for changed in (chat_list('测试室…'),chat_list('测试室'),chat_list('测试室(+3.15)'),chat_list('测 试室(+3.14)'),
                        rows+[row(GROUP,185,720)], rows+[row('其他群',185,350)],rows[:-1]):
            with self.assertRaises(wx.NeedsInput):
                wx.list_target(changed,GROUP,1200,2200)

    def test_header_must_confirm_exact_name_and_member_count(self):
        for s in ('测试室(7)', GROUP,'测试室(+3.14)…(7)', '其他群(7)',
                  GROUP+'(7)A',GROUP+'(7) Another',GROUP+' A(7)',GROUP+'(7) B'):
            with self.assertRaises(wx.NeedsInput):
                wx.group_header([row(s,410,32,380)], GROUP,1200,2200)
        with self.assertRaises(wx.NeedsInput):
            wx.group_header([row(GROUP+'(7)',410,450,380)], GROUP,1200,2200)
        muted = row('测试室 （+3.14）（7） A',410,32,380,70)
        im = Image.new('RGB',(1200,2200),'black')
        draw = ImageDraw.Draw(im)
        draw.rectangle((420,44,709,87), fill='white')
        with self.assertRaises(wx.NeedsInput):
            wx.group_header([muted], GROUP,1200,2200,im)
        draw.ellipse((760,49,766,55), fill='white')
        draw.line((749,52,786,88), fill='white',width=3)
        draw.line((749,83,776,83), fill='white',width=4)
        for suffix in (' A','A'):
            muted['text'] = '测试室 （+3.14）（7）' + suffix
            self.assertIs(wx.group_header([muted], GROUP,1200,2200,im), muted)

    def test_avatars_separate_multiline_and_nickname_and_preserve_duplicates(self):
        image,rows=chat_page('第一条','>第二条','多行\n消息','重复','重复')
        title=wx.group_header(rows,GROUP,*image.size)
        result=wx.bubbles(image,rows,title)
        self.assertEqual([x.text for x in result], ['第一条','第二条','多行消息','重复','重复'])
        self.assertEqual(result[1].side,'right')

    def test_overlap_required_and_sensitive_gaps(self):
        self.assertEqual(wx.join_pages(['a','b','b','c'], ['b','c','d']), ['a','b','b','c','d'])
        for a,b in ((['a'],['c']),(['a','b','b'],['b','b','d'])):
            with self.assertRaises(wx.NeedsInput):
                wx.join_pages(a,b)
        image,rows=chat_page('第一条','验证码123456')
        with self.assertRaises(wx.NeedsInput):
            wx.bubbles(image,rows,rows[0])


class ReadTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.driver=NS(display_id=4,tap=AsyncMock(),swipe=AsyncMock())
        self.guard=NS(protected=False,screenshot_changed=False,last_clean_tree={'phone_state':{'packageName':wx.PACKAGE}})
        ui=NS(phone_state={'packageName':wx.PACKAGE},elements=[])
        self.provider=NS(driver=self.driver,private_input=self.guard,latch=run.SafetyLatch(),last_raw_tree=None,
                         get_state=AsyncMock(return_value=ui),screenshot_cache=NS())
        self.result=self.root/'wechat-result.json'
        self.listing=Image.new('RGB',(1200,2200),'black'),chat_list()

    async def replay(self, *frames):
        images=[]
        for image,_ in frames:
            buf=io.BytesIO()
            image.save(buf,format='PNG')
            images.append(buf.getvalue())
        self.provider.screenshot_cache.capture=AsyncMock(side_effect=images)
        ocr=AsyncMock(side_effect=[rows for _,rows in frames])
        with patch('wechat_read.asyncio.sleep',AsyncMock()):
            res=await wx.read_group(dict(goal=GOAL,artifactDir=str(self.root)),self.provider,ocr,run.check_ocr_tap)
        for args in ocr.await_args_list:
            self.assertFalse(args.args[0].exists())
        return res

    async def test_rechecks_group_uses_overlap_and_confines_text_to_owner_file(self):
        page=chat_page('消息三','消息四','消息五')
        res=await self.replay(self.listing,self.listing,page,page,chat_page('消息一','消息二','消息三','消息四'))
        self.assertEqual(res['status'],'preview_ready')
        self.assertEqual(res['wechatMessagesCount'],5)
        self.assertNotIn('消息三',str(res))
        self.assertEqual(self.result.stat().st_mode & 0o777,0o600)
        self.assertEqual(json.loads(self.result.read_text()),{'text':'1. 消息五\n2. 消息四\n3. 消息三\n4. 消息二\n5. 消息一'})
        self.driver.tap.assert_awaited_once()
        self.assertEqual(self.driver.swipe.await_count,2)
        self.assertEqual(list(self.root.iterdir()),[self.result])

    async def test_media_keeps_its_own_slot_without_transcribing_the_image(self):
        image, rows = chat_page('正文一','图片上的字','正文三','正文四','正文五')
        # Rich-colour media is anchored to an avatar like a text bubble.
        texture = Image.new('RGB',(440,160))
        texture.putdata([(i%256,(i//256)%256,i%70) for i in range(440*160)])
        image.paste(texture, (185,545))
        res = await self.replay((image,rows),(image,rows))
        self.assertEqual(res['status'],'preview_ready')
        self.assertEqual(res['wechatMediaCount'],1)
        self.assertIn('4 条文字',res['summary'])
        text = json.loads(self.result.read_text())['text']
        self.assertNotIn('图片上的字',text)
        self.assertIn('4. [图片或表情',text)
        self.assertIn('5. 正文一',text)

    async def test_does_not_deliver_a_previous_page_or_cross_chats(self):
        page=chat_page('消息一','消息二')
        res=await self.replay(page,page,chat_page('信息','消息一',title='其他群(7)'))
        self.assertEqual(res['waitReason'],'call_user')
        self.assertIn('群名',res['summary'])
        self.assertFalse(self.result.exists())
        self.driver.tap.assert_not_awaited()

    async def test_ocr_timeout_is_recoverable_and_never_taps(self):
        for failure, reason in ((TimeoutError(), '识别超时'), (OSError(), '识别失败')):
            with self.subTest(reason=reason):
                result = await self.replay((self.listing[0], failure))
                self.assertEqual((result['status'], result['waitReason']), ('waiting_user', 'call_user'))
                self.assertIn(reason, result['summary'])
                self.assertIn('重新查询', result['summary'])
                self.driver.tap.assert_not_awaited()
                self.driver.swipe.assert_not_awaited()
                self.assertFalse(self.result.exists())

    async def test_no_unconfirmed_tap_or_disclosure(self):
        for frames in ((self.listing,(self.listing[0],chat_list('测试室…'))),
                       ((self.listing[0],chat_list('测试室')),)):
            res=await self.replay(*frames)
            self.assertEqual(res['waitReason'],'call_user')
            self.assertFalse(self.result.exists())
            self.driver.tap.assert_not_awaited()
        self.guard.protected=True
        with self.assertRaises(run.PrivateHandoff):
            await self.replay(self.listing)
        self.guard.protected=False
        self.guard.last_clean_tree=None
        res=await self.replay(self.listing)
        self.assertEqual(res['waitReason'],'call_user')
        self.driver.tap.assert_not_awaited()
