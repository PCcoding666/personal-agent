// The PA service sees opaque field names and fixed status codes. There is no read/export operation.
import Foundation
import Security
import Darwin

struct Failure: Error { let code: String; init(_ code: String) { self.code = code } }
let service = "personal-agent.private-profile.v1"
let official = "https://www.volcengine.com/contact/force-2612-offline?ticketType=Free"

func output(_ value: Any) {
    if let data = try? JSONSerialization.data(withJSONObject: value) { FileHandle.standardOutput.write(data) }
}
func item(_ owner: String) -> [String: Any] {
    [kSecClass as String:kSecClassGenericPassword, kSecAttrService as String:service, kSecAttrAccount as String:owner,
     kSecUseAuthenticationUI as String:kSecUseAuthenticationUIFail]
}
func load(_ owner: String) throws -> [String:String] {
    var q=item(owner); q[kSecReturnData as String]=true
    var result: CFTypeRef?
    let status=SecItemCopyMatching(q as CFDictionary,&result)
    if status == errSecItemNotFound { return [:] }
    guard status == errSecSuccess, let data=result as? Data,
          let obj=try? JSONDecoder().decode([String:String].self,from:data) else { throw Failure("keychain_locked") }
    return obj
}
func store(_ entries:[String:String], owner:String) throws {
    guard !entries.isEmpty, entries.count<=32, entries.allSatisfy({ key, value in
        key.range(of:"^[a-z][a-z0-9_]{0,39}$",options:.regularExpression) != nil &&
        !value.isEmpty && value.utf8.count<=1024 && !value.unicodeScalars.contains(where:{CharacterSet.controlCharacters.contains($0)})
    }) else { throw Failure("invalid_fields") }
    var saved=try load(owner)
    for (k,v) in entries { saved[k]=v }
    guard saved.count<=32 else { throw Failure("too_many_fields") }
    let bytes=try JSONEncoder().encode(saved)
    let query=item(owner)
    let update=SecItemUpdate(query as CFDictionary,[kSecValueData as String:bytes] as CFDictionary)
    if update==errSecSuccess { return }
    guard update==errSecItemNotFound else { throw Failure("keychain_locked") }
    var app:SecTrustedApplication?, access:SecAccess?
    guard SecTrustedApplicationCreateFromPath(nil,&app)==errSecSuccess,let app,
          SecAccessCreate("PA 私密资料" as CFString,[app] as CFArray,&access)==errSecSuccess,let access else {throw Failure("keychain_acl")}
    var add=query; add[kSecAttrAccess as String]=access;add[kSecValueData as String]=bytes
    guard SecItemAdd(add as CFDictionary,nil)==errSecSuccess else {throw Failure("keychain_write")}
}

func adb(_ serial:String,_ args:[String]) throws -> String {
    let proc=Process(),pipe=Pipe()
    let path=["/opt/homebrew/bin/adb","/usr/local/bin/adb"].first{FileManager.default.isExecutableFile(atPath:$0)}
    guard let path else {throw Failure("no_adb")}
    proc.executableURL=URL(fileURLWithPath:path);proc.arguments=["-s",serial]+args
    proc.standardOutput=pipe;proc.standardError=FileHandle.nullDevice;proc.standardInput=FileHandle.nullDevice
    proc.environment=["HOME":NSHomeDirectory(),"PATH":"/usr/bin:/bin"]
    try proc.run()
    let bytes=pipe.fileHandleForReading.readDataToEndOfFile();proc.waitUntilExit()
    guard proc.terminationStatus==0 else {throw Failure("usb_offline")}
    return String(decoding:bytes,as:UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines)
}
func targetURL(_ raw:String) -> Bool {
    guard let u=URLComponents(string:raw) else{return false}
    return u.scheme=="https" && u.host=="www.volcengine.com" && u.user==nil && u.password==nil && u.port==nil &&
      u.path=="/contact/force-2612-offline" && u.queryItems==[URLQueryItem(name:"ticketType",value:"Free")]
}
final class Page {
    let ws:URLSessionWebSocketTask
    var sequence=0
    init(_ ws:URLSessionWebSocketTask){self.ws=ws;ws.resume()}
    func evaluate(_ expression:String) async throws -> Any? {
        sequence+=1
        let command:[String:Any]=["id":sequence,"method":"Runtime.evaluate","params":["expression":expression,"returnByValue":true,"awaitPromise":true,"userGesture":true]]
        let data=try JSONSerialization.data(withJSONObject:command)
        try await ws.send(.string(String(decoding:data,as:UTF8.self)))
        while true {
            let msg=try await ws.receive();let bytes:Data
            switch msg {case .data(let d):bytes=d;case .string(let s):bytes=Data(s.utf8);@unknown default:throw Failure("browser_error")}
            guard let reply=try JSONSerialization.jsonObject(with:bytes) as? [String:Any] else{throw Failure("browser_error")}
            if reply["id"] as? Int != sequence {continue}
            guard let obj=reply["result"] as? [String:Any],obj["exceptionDetails"]==nil,
                  let value=obj["result"] as? [String:Any] else{throw Failure("page_changed")}
            return value["value"]
        }
    }
}
let gate = """
location.href.split('#')[0]==='https://www.volcengine.com/contact/force-2612-offline?ticketType=Free' &&
window.self===window.top && document.visibilityState==='visible' &&
[...document.querySelectorAll('input[type=radio]:checked')].length===1 &&
[...document.querySelectorAll('input[type=radio]:checked')].some(e=>/探索票\\s*[¥￥]\\s*0\\s*\\/张/.test((e.closest('label')||e.parentElement).innerText)) &&
!document.body.innerText.includes('请填写手机号验证码') && !document.body.innerText.includes('同意并注册')
"""
func operate(_ operation:String, owner:String, serial:String) async throws -> String {
    guard serial.range(of:"^[A-Za-z0-9]{4,64}$",options:.regularExpression) != nil,
          try adb(serial,["get-state"])=="device" else {throw Failure("usb_offline")}
    let lockDir=URL(fileURLWithPath:NSHomeDirectory()).appendingPathComponent(".local/state/personal-agent")
    try FileManager.default.createDirectory(at:lockDir,withIntermediateDirectories:true)
    let fd=open(lockDir.appendingPathComponent("mobile-device.lock").path,O_CREAT|O_RDWR,0o600)
    guard fd>=0 else{throw Failure("device_busy")};defer{close(fd)}
    guard flock(fd,LOCK_EX|LOCK_NB)==0 else{throw Failure("device_busy")}
    func focused() throws -> String {
        try adb(serial,["shell","dumpsys","window"]).components(separatedBy:"\n").first{$0.contains("mCurrentFocus=Window{")} ?? ""
    }
    if operation=="safe" {
        let f=try focused()
        guard !f.isEmpty && !f.contains("com.tencent.mm/") && !f.contains("com.android.systemui/") else {throw Failure("private_form_open")}
    }
    if operation != "safe" {
        if try operation=="fill" && !focused().contains("com.android.chrome/"){
            _ = try adb(serial,["shell","am","start","-W","-a","android.intent.action.MAIN","-c","android.intent.category.LAUNCHER","-p","com.android.chrome"])
        }
        let focus=try adb(serial,["shell","dumpsys","window"]).components(separatedBy:"\n").first{$0.contains("mCurrentFocus=Window{")} ?? ""
        guard focus.contains("com.android.chrome/") else {throw Failure("browser_not_foreground")}
    }
    guard let port=Int(try adb(serial,["forward","tcp:0","localabstract:chrome_devtools_remote"])),port>0,port<=65535 else {throw Failure("usb_forward")}
    defer{_ = try? adb(serial,["forward","--remove","tcp:\(port)"])}
    let cfg=URLSessionConfiguration.ephemeral;cfg.connectionProxyDictionary=[:];cfg.timeoutIntervalForRequest=6;cfg.httpCookieStorage=nil;cfg.urlCache=nil
    let session=URLSession(configuration:cfg);defer{session.invalidateAndCancel()}
    let (data,_)=try await session.data(from:URL(string:"http://127.0.0.1:\(port)/json/list")!)
    guard let tabs=try JSONSerialization.jsonObject(with:data) as? [[String:Any]] else {throw Failure("browser_tab")}
    var visible:[Page]=[]
    for tab in tabs where tab["type"] as? String=="page" && targetURL(tab["url"] as? String ?? "") {
        guard let id=tab["id"] as? String,id.range(of:"^[0-9A-Za-z-]{1,80}$",options:.regularExpression) != nil else {throw Failure("browser_tab")}
        let page=Page(session.webSocketTask(with:URL(string:"ws://127.0.0.1:\(port)/devtools/page/\(id)")!))
        if operation=="safe" {
            let present=try await page.evaluate("!!(document.querySelector('#Participant_input')?.value || document.querySelector('#id_number_input')?.value)")
            guard present as? Bool == false else {throw Failure("private_form_open")}
        } else if try await page.evaluate(gate) as? Bool==true {visible.append(page)}
    }
    if operation=="safe" {return "safe"}
    guard visible.count==1 else {throw Failure("free_form_not_found")}
    let page=visible[0]
    if operation=="check" {
        guard try await page.evaluate("!!(document.querySelector('input#Participant_input') && document.querySelector('input#id_number_input') && document.querySelector('#id_type_input'))") as? Bool==true else {throw Failure("form_incomplete")}
        return "form_ready"
    }
    let profile=try load(owner)
    guard let name=profile["name"],let number=profile["document_number"],let type=profile["document_type"] else {throw Failure("missing_identity")}
    let values=try JSONEncoder().encode(["name":name,"number":number,"type":type])
    let expression="""
    (async p=>{
      const valid=()=>(\(gate));
      if(!valid())return 'page_changed';
      const visible=e=>e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';
      const single=sel=>{const hits=[...document.querySelectorAll(sel)].filter(visible);return hits.length===1?hits[0]:null};
      const widget=single('#id_type_input');if(!widget)return 'form_incomplete';
      if(widget.innerText.trim()!==p.type){
        if(widget.getAttribute('aria-expanded')!=='true')widget.click();
        await new Promise(r=>setTimeout(r,250));
        const popup=document.getElementById(widget.getAttribute('aria-controls'));
        const hits=[...(popup?.querySelectorAll('[role=option]')||[])].filter(e=>visible(e)&&e.innerText.trim()===p.type);
        if(hits.length!==1||!valid())return 'document_type';
        (hits[0].querySelector('.arco-select-option')||hits[0]).click();
        await new Promise(r=>setTimeout(r,250));
      }
      const a=single('input#Participant_input'),b=single('input#id_number_input');
      if(!valid()||!a||!b||a.disabled||b.disabled||a.readOnly||b.readOnly||widget.innerText.trim()!==p.type)return 'form_incomplete';
      if((a.value&&a.value!==p.name)||(b.value&&b.value!==p.number))return 'different_identity';
      const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
      for(const [e,v] of [[a,p.name],[b,p.number]]){
        if(e.value!==v){set.call(e,v);e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));}
      }
      await new Promise(r=>setTimeout(r,200));
      return valid() && single('input#Participant_input')?.value===p.name && single('input#id_number_input')?.value===p.number?'filled':'unverified';
    })(\(String(decoding:values,as:UTF8.self)))
    """
    let result=try await page.evaluate(expression) as? String
    guard result=="filled" else {
        throw Failure(["page_changed","form_incomplete","document_type","different_identity","unverified"].contains(result ?? "") ? result! : "unverified")
    }
    return "filled"
}

@main struct Broker {
    static func main() async {
        do {
            let args=CommandLine.arguments
            guard args.count>=3,args[2].range(of:"^[0-9a-f]{64}$",options:.regularExpression) != nil else {throw Failure("invalid_request")}
            let op=args[1], owner=args[2]
            switch op {
            case "save":
                let raw=FileHandle.standardInput.readDataToEndOfFile();guard raw.count<=32768 else{throw Failure("invalid_fields")}
                let fields=try JSONDecoder().decode([String:String].self,from:raw)
                try store(fields,owner:owner);output(["status":"saved","fields":fields.keys.sorted().map{"private."+$0}])
            case "test-cleanup":
                // Only the fixed synthetic principal can be removed by the test suite.
                guard owner==String(repeating:"0",count:64) else{throw Failure("invalid_request")}
                let status=SecItemDelete(item(owner) as CFDictionary)
                guard status==errSecSuccess || status==errSecItemNotFound else{throw Failure("keychain_locked")}
                output(["status":"cleared"])
            case "status":
                output(["status":"ready","fields":try load(owner).keys.sorted().map{"private."+$0}])
            case "fill","check","safe":
                guard args.count==4 else {throw Failure("invalid_request")}
                output(["status":try await operate(op,owner:owner,serial:args[3])])
            default:throw Failure("unsupported")
            }
        }catch {output(["status":"error","code":(error as? Failure)?.code ?? "private_operation_failed"]);exit(1)}
    }
}
