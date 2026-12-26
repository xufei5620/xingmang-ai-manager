import backdrop from '../../assets/phone/backdrop.webp'
import pottery from '../../assets/phone/pottery.webp'
import symbol from '../../assets/brand/symbol-standard.svg'
import { Icon } from '../../ui/Icon'

/** 左边那部手机只是示意图，里面的按钮不能点，读屏软件也跳过。 */
export function PhoneIllustration() {
  return (
    <div className="phone-picture" aria-hidden="true">
      <img className="phone-backdrop" src={backdrop} alt="" />
      <div className="phone-body">
        <div className="phone-screen">
          <div className="phone-status"><span>19:46</span><Icon name="wifi" size={14} /></div>
          <div className="phone-contact"><span><img src={symbol} height={19} alt="" /></span><b>星芒</b></div>
          <div className="phone-chat">
            <p className="phone-bubble mine">现在进展如何？</p>
            <p className="phone-bubble">陶艺课预约进行到第 4 步，页面已可预览。</p>
            <div className="phone-photo" style={{ backgroundImage: `url(${pottery})` }}><b>亲手制作<br />一只碗</b></div>
            <div className="phone-bubble">
              <b>Codex 请求运行命令</b>
              <p>AI 说明：安装短信组件，用于发送预约提醒</p>
              <code>npm install sms-kit</code>
              <div className="phone-answers"><span>拒绝</span><span className="primary">允许一次</span></div>
            </div>
          </div>
          <div className="phone-input"><span>输入消息</span></div>
        </div>
      </div>
    </div>
  )
}
