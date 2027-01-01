package testfixture

import (
	"fmt"
	"io"
	"net/http"
	"sync/atomic"
	"testing"
)

// KubernetesHandler simulates an ARC pool with six slots. A negative replica count simulates denied access.
func KubernetesHandler(t *testing.T, desired *atomic.Int32, authorization string) http.Handler {
	t.Helper()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != authorization || r.Method != http.MethodGet {
			t.Error("unexpected credentials or method at Kubernetes API")
		}
		const resources = "/apis/actions.github.com/v1alpha1/namespaces/runners/"
		switch r.URL.Path {
		case resources + "autoscalingrunnersets/linux":
			io.WriteString(w, `{"metadata":{"namespace":"runners","name":"linux","uid":"ars","labels":{"actions.github.com/organization":"acme"},"generation":1},"spec":{"maxRunners":6},"status":{"observedGeneration":1,"phase":"Running"}}`)
		case "/api/v1/namespaces/system/pods":
			io.WriteString(w, `{"items":[{"metadata":{"namespace":"system","labels":{"actions.github.com/organization":"acme","actions.github.com/scale-set-name":"linux","actions.github.com/scale-set-namespace":"runners","app.kubernetes.io/component":"runner-scale-set-listener"},"ownerReferences":[{"kind":"AutoscalingListener","apiVersion":"actions.github.com/v1alpha1","controller":true}]},"status":{"phase":"Running","conditions":[{"type":"Ready","status":"True"}]}}]}`)
		case resources + "ephemeralrunnersets/linux":
			if desired.Load() < 0 {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			fmt.Fprintf(w, `{"metadata":{"namespace":"runners","name":"linux","uid":"ers","ownerReferences":[{"apiVersion":"actions.github.com/v1alpha1","kind":"AutoscalingRunnerSet","controller":true,"uid":"ars","name":"linux"}]},"spec":{"replicas":%d},"status":{"phase":"Running"}}`, desired.Load())
		case resources + "ephemeralrunners":
			io.WriteString(w, `{"items":[]}`)
		default:
			t.Error("unexpected request", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	})
}
