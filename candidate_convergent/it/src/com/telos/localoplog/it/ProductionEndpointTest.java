package com.telos.localoplog.it;

import com.telos.localoplog.core.ProductionEndpoint;
import com.telos.localoplog.core.Journal;
import com.telos.localoplog.core.Engine;
import com.telos.localoplog.core.Statement;
import java.nio.file.Files;
import java.io.File;

public final class ProductionEndpointTest {
    private static int passed;
    private static void check(String label, boolean ok) {
        if (!ok) throw new AssertionError(label);
        passed++; System.out.println("PASS "+label);
    }
    public static void main(String[] args) throws Exception {
        String old=ProductionEndpoint.ORIGINAL, current=ProductionEndpoint.CANONICAL;
        check("saved release address upgrades to canonical service", current.equals(ProductionEndpoint.networkOrigin(old)));
        check("canonical service is idempotent", current.equals(ProductionEndpoint.networkOrigin(current)));
        for (String custom:new String[]{"http://10.0.2.2:7804","http://127.0.0.1:7897","https://school.example",
                old+".attacker.example",old+"/another-service",old+":444",old+"?query=x","http://diary.13.60.94.169.nip.io",
                "https://diary.62.83.126.242.nip.io"}) {
            check("custom origin unchanged: "+custom, custom.equals(ProductionEndpoint.networkOrigin(custom)));
            check("custom storage identity unchanged: "+custom, custom.equals(ProductionEndpoint.journalOrigin(custom)));
        }
        String cls="class_endpoint_test";
        String originalKey=Journal.sha256(old+"|"+cls).substring(0,16);
        check("old release journal filename unchanged", originalKey.equals(Journal.classKey(old,cls)));
        check("canonical service opens original journal filename", originalKey.equals(Journal.classKey(current,cls)));
        check("different classes remain isolated", !Journal.classKey(current,cls).equals(Journal.classKey(current,"other_class")));
        check("unrelated servers remain isolated", !Journal.classKey(current,cls).equals(Journal.classKey("https://school.example",cls)));
        File root=Files.createTempDirectory("diary-origin-upgrade").toFile();
        Engine.Session before=new Engine.Session(); before.baseUrl=old; before.classId=cls; before.participantId="p_test";
        Engine legacy=new Engine(root,before);
        Statement pending=new Statement(); pending.id="s_endpoint_test"; pending.kind=Statement.ADD;
        pending.cellId="cel_test"; pending.text="Keep this offline assignment"; pending.createdAt=123;
        legacy.journal().append(pending.toMap());
        byte[] bytes=Files.readAllBytes(legacy.journal().file().toPath());
        Engine.Session after=new Engine.Session(); after.baseUrl=current; after.classId=cls; after.participantId="p_test";
        Engine upgraded=new Engine(root,after);
        check("no journal relocation", legacy.journal().file().equals(upgraded.journal().file()));
        check("pending assignment survives upgrade", upgraded.pending().size()==1 && upgraded.pending().get(0).text.equals(pending.text));
        check("upgrade does not rewrite journal bytes", java.util.Arrays.equals(bytes,Files.readAllBytes(upgraded.journal().file().toPath())));
        check("icon/completion namespace preserved", (old+":"+cls+":p_test:").equals(ProductionEndpoint.journalOrigin(current)+":"+cls+":p_test:"));
        System.out.println("PRODUCTION ENDPOINT RESULT "+passed+" passed, 0 failed");
    }
}
