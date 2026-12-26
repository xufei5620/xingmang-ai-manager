import potteryKids from '../../assets/samples/pottery-kids.webp'
import './samples.css'

/** 示例作品，只在预览里用。 */
export function SignupSample() {
  return (
    <div className="sample-signup">
      <div>
        <i style={{ backgroundImage: `url("${potteryKids}")` }} />
        <div className="form">
          <b>周末陶艺体验</b>
          <span className="when">12 月 26 日，下午 2 点</span>
          {['姓名', '电话', '参加人数'].map((label) => <div key={label} className="field">{label}<i /></div>)}
          <span className="submit">报名</span>
        </div>
      </div>
    </div>
  )
}
